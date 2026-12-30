import io,json,unittest,urllib.error
from briefing_failure import failure_category, failure_label, remember_result_rejection
from model_runtime import ModelBusy

class BriefingFailureTests(unittest.TestCase):
    def test_output_failures_are_distinct_without_returning_content(self):
        self.assertEqual(failure_category(ValueError('Truncated model output'),'generate'),'truncated_output')
        self.assertEqual(failure_category(json.JSONDecodeError('private text','secret source',0),'generate'),'malformed_json')
        self.assertEqual(failure_category(ValueError('secret source'),'generate'),'unclassified_validation')
        self.assertEqual(failure_category(RuntimeError('private token'),'claim'),'unclassified')
    def test_stale_lease_is_not_confused_with_archive_http_failure(self):
        error=urllib.error.HTTPError('https://private',409,'secret',{},None)
        for phase in ['persist','pinned']:
            self.assertEqual(failure_category(error,phase),'stale_lease')
        for phase in ['archive','claim','generate']:
            self.assertEqual(failure_category(error,phase),'http_error')
    def test_transport_and_resource_deferrals(self):
        self.assertEqual(failure_category(TimeoutError(),'generate'),'transport')
        self.assertEqual(failure_category(ModelBusy(),'generate'),'capacity_deferred')

    def test_persisted_labels_keep_phase_and_http_status_without_content(self):
        self.assertEqual(failure_label(ValueError('Truncated model output'), 'generate'), 'truncated_output:generate')
        self.assertEqual(failure_label(json.JSONDecodeError('private text', 'secret', 0), 'generate'), 'malformed_json:generate')
        error=urllib.error.HTTPError('https://secret-token',502,'private content',{},None)
        self.assertEqual(failure_label(error, 'persist'), 'http_error:persist:http_502')
        self.assertEqual(failure_label(RuntimeError('private token'), 'secret phase'), 'unclassified:unknown')
        self.assertLess(len(failure_label(error, 'archive')),100)

    def test_only_exact_bounded_result_rejections_get_a_specific_category(self):
        message = 'Briefing must be in English; output held for review.'
        for status, body, content_type, length, reason in [
            (422, {'error': message}, 'application/json', None, 'briefing_language_guard'),
            (422, {'error': message, 'other': 'withheld'}, 'application/json', None, 'http_error'),
            (422, {'error': 'synthetic secret'}, 'application/json', None, 'http_error'),
            (422, {'error': message}, 'text/html', None, 'http_error'),
            (422, {'error': message}, 'application/json', 2048, 'http_error'),
            (422, {'error': message}, 'application/json', 3, 'http_error'),
            (400, {'error': message}, 'application/json', None, 'http_error'),
        ]:
            with self.subTest(status=status, reason=reason, length=length):
                raw = json.dumps(body).encode()
                error = urllib.error.HTTPError('http://fixture', status, '', {
                    'Content-Type': content_type, 'Content-Length': str(length if length is not None else len(raw)),
                }, io.BytesIO(raw))
                remember_result_rejection(error)
                self.assertEqual(failure_category(error, 'persist'), reason)
                self.assertEqual(failure_category(error, 'pinned'), 'http_error')
                self.assertNotIn('synthetic secret', failure_label(error, 'persist'))
