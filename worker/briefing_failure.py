"""Content-free failure categories for public briefing work."""
import http.client
import json
import urllib.error


RESULT_REJECTIONS = {
    'Briefing must be in English; output held for review.': 'briefing_language_guard',
    'Source evidence is an error message; briefing held for review': 'source_evidence_failure',
}


def remember_result_rejection(error):
    """Recognize only bounded, exact result error envelopes already sent by News."""
    if error.code != 422 or error.headers is None or error.fp is None:
        return
    content_type = error.headers.get('Content-Type', '').partition(';')[0].strip().lower()
    if content_type != 'application/json' or error.headers.get('Content-Encoding', 'identity').lower() != 'identity':
        return
    try:
        size = int(error.headers.get('Content-Length', '0'))
        if not 0 < size <= 512:
            return
        body = error.read(size)
        if len(body) != size:
            return
        value = json.loads(body)
    except (OSError, ValueError, http.client.HTTPException):
        return
    if isinstance(value, dict) and set(value) == {'error'} and isinstance(value['error'], str):
        error.briefing_result_rejection = RESULT_REJECTIONS.get(value['error'])


def failure_category(error, phase):
    if isinstance(error, urllib.error.HTTPError):
        if error.code == 409 and phase in ('persist','pinned'):
            return 'stale_lease'
        if error.code == 422 and phase == 'persist':
            reason = vars(error).get('briefing_result_rejection')
            if reason in RESULT_REJECTIONS.values():
                return reason
        return 'http_error'
    if isinstance(error, (urllib.error.URLError, TimeoutError, ConnectionError)):
        return 'transport'
    if isinstance(error, json.JSONDecodeError):
        return 'malformed_json'
    if type(error).__name__ == 'KeyPointQualityError':
        return 'key_point_quality'
    if isinstance(error, ValueError):
        return 'truncated_output' if str(error) == 'Truncated model output' else 'unclassified_validation'
    if type(error).__name__ == 'ModelBusy':
        return 'capacity_deferred'
    return 'unclassified'

def failure_label(error, phase):
    """Persist bounded diagnostics, never exception text, URLs or model output."""
    safe_phase = phase if phase in ('claim', 'generate', 'persist', 'archive', 'pinned') else 'unknown'
    label = failure_category(error, safe_phase) + ':' + safe_phase
    if isinstance(error, urllib.error.HTTPError) and isinstance(error.code, int) and 100 <= error.code <= 599:
        label += ':http_' + str(error.code)
    return label
