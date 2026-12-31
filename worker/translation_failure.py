"""Bounded diagnostic labels; never return exception text or source content."""
import json
import urllib.error

def failure_category(error, phase):
    if isinstance(error, urllib.error.HTTPError):
        if phase=='persist' and error.code==409:
            return 'stale_lease'
        return 'http_error'
    if isinstance(error, (urllib.error.URLError, TimeoutError, ConnectionError)):
        return 'transport'
    if isinstance(error, json.JSONDecodeError):
        return 'malformed_json'
    if isinstance(error, ValueError):
        return {
            'Invalid translation':'invalid_size',
            'Translation title exceeds result limit':'invalid_size',
            'Translation summary exceeds result limit':'invalid_size',
            'Translation title and summary exceed result limits':'invalid_size',
            'Output is not confidently English':'language_check',
            'Source text was not translated':'unchanged_text',
            'Truncated model output':'truncated_output',
        }.get(str(error),'unclassified_validation')
    if type(error).__name__=='LangDetectException':
        return 'language_detection'
    return 'unclassified'


_LOCAL_RESULT_LIMITS = {
    'Translation title exceeds result limit': 'title_too_long',
    'Translation summary exceeds result limit': 'summary_too_long',
    'Translation title and summary exceed result limits': 'title_and_summary_too_long',
}
_RESULT_REJECTION_CODES = frozenset(_LOCAL_RESULT_LIMITS.values()) | {
    'invalid_json', 'invalid_schema', 'missing_translated_fields', 'unchanged_source',
}


def result_rejection_category(error, phase, result_url):
    if phase == 'translate' and type(error) is ValueError:
        return _LOCAL_RESULT_LIMITS.get(str(error), 'unknown')
    if (phase != 'persist' or not isinstance(error, urllib.error.HTTPError)
            or error.code != 400 or error.geturl() != result_url or error.headers is None):
        return 'unknown'
    # The authenticated result endpoint supplies a bounded code in its headers.
    # Do not read an error body that may contain content or stall on the network.
    codes = error.headers.get_all('X-News-Translation-Rejection', [])
    if len(codes) == 1 and codes[0] in _RESULT_REJECTION_CODES:
        return codes[0]
    return 'unknown'



def result_disposition(reply, *expected):
    if (type(reply) is dict and reply.keys() == {'ok', 'disposition'} and reply['ok'] is True
            and type(reply['disposition']) is str and reply['disposition'] in expected):
        return reply['disposition']
    return 'unconfirmed'
