import hashlib
import io
import json
import pathlib
import runpy
import tempfile
import unittest
import urllib.error
from contextlib import nullcontext
from email.message import Message
from unittest.mock import patch

from briefing_failure import failure_label
from briefing_quality import BRIEFING_RESPONSE_TOKENS, briefing_request
from briefing_recovery import transient
from model_runtime import ModelBusy, ModelContextExceeded, completion
from model_supervisor import Supervisor, completion_response


def http_error(status, payload, content_type='application/json'):
    headers = Message()
    headers['Content-Type'] = content_type
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return urllib.error.HTTPError('http://127.0.0.1/test', status, '', headers, io.BytesIO(body))


def overflow():
    return {'error': {
        'type': 'exceed_context_size_error',
        'code': 400,
        'n_prompt_tokens': 4728,
        'n_ctx': 4096,
        'message': 'sensitive model diagnostic',
    }}


class BriefingModelContextTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = pathlib.Path(self.temp.name)
        self.supervisor = Supervisor('unused', self.state)
        self.registry = {
            'models': {'fake': {
                'endpoint': 'http://127.0.0.1/test',
                'status': 'approved',
                'quantization': 'fixture',
                'max_tokens': 320,
                'sha256': '0' * 64,
            }},
            'routes': {'briefing': 'fake', 'translation': 'fake'},
        }
        self.config = {'model_gateway': 'http://127.0.0.1/gateway', 'model_registry': 'unused'}

    def upstream(self, error, mode='production', task='briefing'):
        with (patch('model_supervisor.read_registry', return_value=self.registry),
              patch('model_supervisor.model_slot', return_value=nullcontext()),
              patch.object(self.supervisor, 'prepare'),
              patch('model_supervisor.urllib.request.urlopen', side_effect=error) as model):
            try:
                return completion_response(self.supervisor, {'model': 'fake'}, mode, task)
            finally:
                model.assert_called_once()

    def worker(self, error, task='briefing'):
        with (patch('model_runtime.read_registry', return_value=self.registry),
              patch('model_runtime.urllib.request.urlopen', side_effect=error) as gateway):
            try:
                return completion(self.config, self.state, {'model': 'fake'}, task)
            finally:
                gateway.assert_called_once()

    def test_confirmed_context_excess_is_counted_under_existing_retry_policy(self):
        status, response = self.upstream(http_error(400, overflow()))
        self.assertEqual((status, response), (413, {'error': 'briefing_context_exceeded'}))
        with self.assertRaises(ModelContextExceeded) as rejected:
            self.worker(http_error(status, response))
        self.assertFalse(transient(rejected.exception))
        self.assertEqual(failure_label(rejected.exception, 'generate'), 'model_context_exceeded:generate')
        events = (self.state / 'model-events.jsonl').read_text()
        self.assertEqual(json.loads(events)['error'], 'ModelContextExceeded')
        self.assertNotIn('sensitive model diagnostic', events)

    def test_unrelated_or_ambiguous_upstream_errors_are_not_classified(self):
        for status, body, content_type in [
            (502, overflow(), 'application/json'),
            (400, {}, 'application/json'),
            (400, b'invalid json', 'application/json'),
            (400, overflow(), 'text/plain'),
            (400, b' ' * 4097, 'application/json'),
            (400, {'error': {**overflow()['error'], 'n_prompt_tokens': True}}, 'application/json'),
            (400, {'error': {**overflow()['error'], 'n_prompt_tokens': 2000}}, 'application/json'),
        ]:
            with self.subTest(status=status, body_type=type(body).__name__), self.assertRaises(urllib.error.HTTPError) as rejected:
                self.upstream(http_error(status, body, content_type))
            self.assertEqual(rejected.exception.code, status)

    def test_benchmark_and_translation_keep_existing_error_policy(self):
        for mode, task in [('benchmark', 'briefing'), ('production', 'translation')]:
            with self.subTest(mode=mode, task=task), self.assertRaises(urllib.error.HTTPError):
                self.upstream(http_error(400, overflow()), mode, task)
        with self.assertRaises(urllib.error.HTTPError):
            self.worker(http_error(413, {'error': 'briefing_context_exceeded'}), 'translation')

    def test_unknown_gateway_failure_still_defers_and_unknown_413_stays_generic(self):
        with self.assertRaises(urllib.error.HTTPError) as outage:
            self.worker(http_error(502, {'error': 'HTTPError'}))
        self.assertTrue(transient(outage.exception))
        with self.assertRaises(ModelBusy):
            self.worker(http_error(503, {'error': 'busy'}))
        with self.assertRaises(urllib.error.HTTPError) as unknown:
            self.worker(http_error(413, {'error': 'unexpected'}))
        self.assertEqual(failure_label(unknown.exception, 'generate'), 'http_error:generate:http_413')

    def test_worker_commits_one_counted_retry_for_the_exact_lease(self):
        class EndOfTurn(Exception):
            pass

        config = self.state / '.config/bittrees-news'
        config.mkdir(parents=True)
        (config / 'editor.json').write_text(json.dumps({
            'site': 'http://fixture',
            'token': 'fixture',
            'model_url': 'http://fixture/model/v1',
            'model': 'fake',
        }))
        job = {
            'item_id': 'a' * 64, 'lease': 'f40566a2-7362-4c72-80bd-21fb36945afd',
            'kind': 'article', 'source_id': 'fixture', 'title': 'A study',
            'published_at': '2026-01-01', 'excerpt': 'A study enrolled 120 adults during 2025.',
        }
        revision = hashlib.sha256(json.dumps([job['title'], job['excerpt']], separators=(',', ':')).encode()).hexdigest()
        job['job'] = {
            'version': 1, 'schemaVersion': 1, 'promptVersion': 1, 'scope': 'public',
            'task': 'briefing', 'dependencies': ['public-source-evidence'],
            'artifactId': job['item_id'], 'lease': job['lease'],
            'deadline': '2099-01-01T00:00:00Z', 'contentRevision': revision,
        }
        calls = []

        def request(req, **_):
            route = req.full_url.rsplit('/', 1)[-1]
            calls.append((route, json.loads(req.data)))
            if route == 'claim':
                return io.BytesIO(json.dumps(job).encode())
            self.assertEqual(route, 'retry')
            return io.BytesIO(b'{"ok":true}')

        with (patch('pathlib.Path.home', return_value=self.state),
              patch('sys.argv', ['stories.py']),
              patch('briefing_recovery.model_ready', return_value=True),
              patch('model_runtime.completion', side_effect=ModelContextExceeded()) as model,
              patch('urllib.request.urlopen', side_effect=request),
              patch('time.sleep', side_effect=EndOfTurn)):
            with self.assertRaises(EndOfTurn):
                runpy.run_path(str(pathlib.Path(__file__).with_name('stories.py')), run_name='__main__')
            model.assert_called_once()
        self.assertEqual(calls, [
            ('claim', {'phase': 'generation'}),
            ('retry', {
                'id': job['item_id'], 'lease': job['lease'],
                'busy': False, 'error': 'model_context_exceeded:generate',
            }),
        ])
        self.assertFalse((self.state / '.local/state/bittrees-news/generation-pending.json').exists())

    def budgeted_upstream(self, count_result, *, cap=600, mode='production', task='briefing', enabled=True):
        model = self.registry['models']['fake']
        model.update(endpoint='http://127.0.0.1:8081/v1', context=4096,
                     max_tokens=cap, briefing_token_budget=enabled)
        evidence = 'A decisão está em revisão. 東京の資料には日付と制約がある。 ' * 120
        prompt = briefing_request(
            {'title': 'Notícia em Évora', 'kind': 'article', 'published_at': '2026-12-29'},
            evidence, 'fake',
        )
        self.assertEqual(json.loads(prompt['messages'][1]['content'])['evidence'], evidence)
        event = {'choices': [{'finish_reason': 'stop'}]}
        with (patch('model_supervisor.read_registry', return_value=self.registry),
              patch('model_supervisor.model_slot', return_value=nullcontext()),
              patch.object(self.supervisor, 'prepare'),
              patch('model_supervisor.urllib.request.build_opener') as opener,
              patch('model_supervisor.urllib.request.urlopen', return_value=io.BytesIO(json.dumps(event).encode())) as generate):
            tok = opener.return_value.open
            tok.side_effect = count_result if isinstance(count_result, BaseException) else None
            if tok.side_effect is None:
                raw = count_result if isinstance(count_result, bytes) else json.dumps(count_result).encode()
                tok.return_value = io.BytesIO(raw)
            try:
                status, result = completion_response(self.supervisor, prompt, mode, task)
            except ModelBusy:
                status, result = 503, {}
            counted = tok.call_args.args[0] if tok.called else None
            sent = generate.call_args.args[0] if generate.called else None
            self.assertLessEqual(tok.call_count, 1)
            self.assertLessEqual(generate.call_count, 1)
            if counted:
                self.assertEqual(counted.full_url, 'http://127.0.0.1:8081/v1/chat/completions/input_tokens')
                self.assertEqual(tok.call_args.kwargs, {'timeout': 2})
            if sent and counted:
                self.assertEqual(counted.data, sent.data)
            if sent:
                self.assertEqual(json.loads(sent.data)['response_format'], prompt['response_format'])
            return status, result, counted, sent

    def test_exact_budget_preserves_the_full_completion_and_context_margin(self):
        def counted(tokens):
            return {'object': 'response.input_tokens', 'input_tokens': tokens}
        status, _, probe, sent = self.budgeted_upstream(counted(4096 - BRIEFING_RESPONSE_TOKENS - 1))
        self.assertEqual(status, 200)
        self.assertIsNotNone(probe)
        self.assertEqual(json.loads(sent.data)['max_tokens'], 448)
        for size in (4096 - BRIEFING_RESPONSE_TOKENS, 4728, 13914):
            status, response, probe, sent = self.budgeted_upstream(counted(size))
            self.assertEqual((status, response), (413, {'error': 'briefing_context_exceeded'}))
            self.assertIsNotNone(probe)
            self.assertIsNone(sent)

    def test_unknown_budget_never_falls_through_to_inference(self):
        for result in (TimeoutError(), b'not JSON', b' ' * 513, {}, {'object': 'response.input_tokens', 'input_tokens': True}):
            with self.subTest(result=type(result)):
                status, _, probe, sent = self.budgeted_upstream(result)
                self.assertEqual(status, 503)
                self.assertIsNotNone(probe)
                self.assertIsNone(sent)
        status, _, probe, sent = self.budgeted_upstream({}, cap=447)
        self.assertEqual(status, 503)
        self.assertIsNone(probe)
        self.assertIsNone(sent)

    def test_budget_checker_is_opt_in_for_production_briefings_only(self):
        for setup in ({'enabled': False}, {'task': 'translation'}, {'mode': 'benchmark'}):
            status, _, probe, sent = self.budgeted_upstream({}, **setup)
            self.assertEqual(status, 200)
            self.assertIsNone(probe)
            self.assertIsNotNone(sent)
