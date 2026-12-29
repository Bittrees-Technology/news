"""Do not spend briefing claims while the local archive dependency is offline."""
import socket
import urllib.error


def archive_ready():
    try:
        with socket.create_connection(('127.0.0.1', 5001), timeout=2):
            return True
    except OSError:
        return False


def defer_archive_error(error, phase):
    # HTTP errors and malformed responses still follow normal bounded retries.
    # Connection loss after the preflight is a dependency deferral, not quality failure.
    return phase == 'archive' and isinstance(error, urllib.error.URLError) and not isinstance(error, urllib.error.HTTPError)

class ArchiveClaimWindow:
    def __init__(self):
        self.started_at = None
        self.claimed = 0
        self.empty = 0

    def observe(self, reply, now):
        if reply is None:
            self.empty += 1
        elif isinstance(reply, dict) and isinstance(reply.get("document"), dict) and reply.get("lease"):
            self.claimed += 1
        else:
            return None

        if self.started_at is None:
            self.started_at = now
        if now - self.started_at < 300:
            return None

        counts = (self.claimed, self.empty)
        self.started_at = now
        self.claimed = 0
        self.empty = 0
        return counts
