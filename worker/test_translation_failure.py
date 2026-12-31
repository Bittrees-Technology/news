import json, unittest, urllib.error
import ast
from email.message import Message
import io
from pathlib import Path
import re
from types import SimpleNamespace
from uuid import uuid4
from translation_failure import failure_category, result_rejection_category

RESULT_URL = 'https://fixture.invalid/api/editor/translation/result'


class UnreadableErrorBody(io.BytesIO):
    def read(self, *args):
        raise AssertionError('The worker attempted to read private error content')


def http_error(status, codes=(), url=RESULT_URL):
    headers = Message()
    for code in codes:
        headers['X-News-Translation-Rejection'] = code
    return urllib.error.HTTPError(url, status, 'PRIVATE_ERROR', headers, UnreadableErrorBody(b'PRIVATE_BODY'))

class TranslationFailureTests(unittest.TestCase):
    def test_validation_categories(self):
        for message, category in [('Invalid translation','invalid_size'),('Output is not confidently English','language_check'),('Source text was not translated','unchanged_text'),('Truncated model output','truncated_output')]:
            self.assertEqual(failure_category(ValueError(message),'translate'),category)
    def test_transport_and_phase(self):
        e=urllib.error.HTTPError('https://example.org/private',409,'private',{},None)
        self.assertEqual(failure_category(e,'persist'),'stale_lease')
        self.assertEqual(failure_category(e,'translate'),'http_error')
        self.assertEqual(failure_category(urllib.error.URLError('private'),'claim'),'transport')
    def test_no_exception_content(self):
        self.assertEqual(failure_category(ValueError('private source text'),'translate'),'unclassified_validation')
        self.assertEqual(failure_category(Exception('secret'),'claim'),'unclassified')
        self.assertEqual(failure_category(json.JSONDecodeError('private','secret',0),'translate'),'malformed_json')

    def test_result_header_is_exact_and_allowlisted(self):
        for status, codes, target, reason in [
            (400, ['invalid_json'], RESULT_URL, 'invalid_json'),
            (400, ['invalid_schema'], RESULT_URL, 'invalid_schema'),
            (400, ['unchanged_source'], RESULT_URL, 'unchanged_source'),
            (400, ['missing_translated_fields'], RESULT_URL, 'missing_translated_fields'),
            (400, ['title_too_long'], RESULT_URL, 'title_too_long'),
            (400, ['summary_too_long'], RESULT_URL, 'summary_too_long'),
            (400, ['title_and_summary_too_long'], RESULT_URL, 'title_and_summary_too_long'),
            (400, [], RESULT_URL, 'unknown'),
            (400, ['private input'], RESULT_URL, 'unknown'),
            (400, ['title_too_long', 'title_too_long'], RESULT_URL, 'unknown'),
            (400, ['title_too_long'], RESULT_URL+'-elsewhere', 'unknown'),
            (409, ['title_too_long'], RESULT_URL, 'unknown'),
        ]:
            with self.subTest(status=status, reason=reason):
                self.assertEqual(result_rejection_category(http_error(status, codes, target), 'persist', RESULT_URL), reason)

    def test_exact_worker_loop_correlates_only_one_lease_and_keeps_retry(self):
        tree = ast.parse(Path(__file__).with_name('translate.py').read_text())
        names = {'translate', 'translate_text', '_translate_text', 'code_point_length'}
        isolated = ast.Module(body=[
            node for node in tree.body if isinstance(node, ast.While)
            or (isinstance(node, ast.FunctionDef) and node.name in names)
        ], type_ignores=[])
        source = {'title': 'PRIVATE_SOURCE_TITLE', 'summary': 'PRIVATE_SOURCE_SUMMARY'}
        cases = [
            ('😀'*600, 'a'*1800, None, False, None),
            ('😀'*600+'a', 'Summary', None, False, 'title_too_long'),
            ('Title', 'a'*1801, None, False, 'summary_too_long'),
            ('a'*601, 'a'*1801, None, False, 'title_and_summary_too_long'),
            ('Title', 'Summary', http_error(400, ['unchanged_source']), False, 'unchanged_source'),
            ('Title', 'Summary', http_error(409), True, 'unknown'),
            ('Title', 'Summary', urllib.error.URLError('PRIVATE_LOST_ACK'), True, 'unknown'),
        ]
        index = -1
        posts = []
        logs = []
        waits = []

        class Finished(BaseException):
            pass

        class ModelBusy(Exception):
            pass

        def api(path, payload):
            nonlocal index, languages
            if path == 'claim':
                index += 1
                if index == len(cases):
                    raise Finished
                languages = iter(['pt', 'pt', 'pt', 'en'])
                return {'key': f'PRIVATE_KEY_{index}', 'lease': f'PRIVATE_LEASE_{index}', 'payload': source}
            self.assertEqual(path, 'result')
            self.assertEqual(payload['key'], f'PRIVATE_KEY_{index}')
            self.assertEqual(payload['lease'], f'PRIVATE_LEASE_{index}')
            failed = payload.get('error', False)
            posts.append((index, failed))
            if failed:
                self.assertNotIn('title', payload)
                self.assertNotIn('summary', payload)
                if cases[index][3]:
                    raise urllib.error.URLError('PRIVATE_LOST_SETTLEMENT')
            elif cases[index][2]:
                raise cases[index][2]
            return {'ok': True}

        def log(fmt, *args):
            logs.append((index, fmt % args))

        languages = iter(())
        env = dict(api=api, ModelBusy=ModelBusy, used_models=set(),
                   logging=SimpleNamespace(info=log, warning=log),
                   time=SimpleNamespace(monotonic=lambda: 0, sleep=waits.append),
                   config={'site': 'https://fixture.invalid'},
                   idle_polling=SimpleNamespace(reset=lambda: None),
                   detect_langs=lambda _: [SimpleNamespace(lang=next(languages), prob=.999)],
                   local_translation=lambda field, lang: cases[index][0 if field == source['title'] else 1],
                   report=lambda *_: None, uuid4=uuid4, failure_category=failure_category,
                   result_rejection_category=result_rejection_category)
        with self.assertRaises(Finished):
            exec(compile(isolated, 'translate.py', 'exec'), env)
        self.assertEqual(posts, [(0, False), (1, True), (2, True), (3, True),
                                (4, False), (4, True), (5, False), (5, True), (6, False), (6, True)])
        self.assertEqual(waits, [15]*6)
        attempts = set()
        for i, (_, _, persist_error, lost_settlement, reason) in enumerate(cases):
            lines = [text for j, text in logs if i == j and 'attempt=' in text]
            if reason is None:
                self.assertEqual(lines, [])
                continue
            phase = 'persist' if persist_error else 'translate'
            outcome = 'unconfirmed' if lost_settlement else 'acknowledged'
            self.assertEqual(len(lines), 2)
            match = re.fullmatch(r'Translation result failure: attempt=([a-f0-9]{32}) phase=(\w+) reason=(\w+)', lines[0])
            self.assertIsNotNone(match)
            token, logged_phase, logged_reason = match.groups()
            self.assertEqual((logged_phase, logged_reason), (phase, reason))
            self.assertNotIn(token, attempts)
            attempts.add(token)
            self.assertEqual(lines[1], f'Translation failure report: attempt={token} outcome={outcome}')
            self.assertNotIn('PRIVATE_', '\n'.join(lines))
