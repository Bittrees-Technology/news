import io
import json
import logging
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from editor import run_cycle
from idle_polling import IdlePolling


JOB = {"id": "2026-12-28T19:57", "items": [
    {"id": f"{number:064x}", "title": f"Source evidence {number}.", "topic": "Science"}
    for number in range(3)
]}
CONFIG = {"site": "https://editor.invalid", "token": "synthetic-private-token"}
PRIVATE_MARKER = "synthetic-withheld-body"


class Response(io.BytesIO):
    status = 200


class EditorStageTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name)
        self.file = self.state / "2026-12-28T19-57-grounded.json"
        self.idle = IdlePolling(25, 60)
        self.requests = []

    def drive(self, *answers):
        queue = iter(answers)

        def open_response(request, timeout):
            self.assertEqual(timeout, 60)
            self.requests.append((request.full_url.rsplit("/", 1)[-1], json.loads(request.data)))
            answer = next(queue)
            if isinstance(answer, Exception):
                raise answer
            if isinstance(answer, Response):
                return answer
            return Response(answer if isinstance(answer, bytes) else json.dumps(answer).encode())

        with self.assertLogs(level=logging.INFO) as logs:
            delay = run_cycle(CONFIG, self.state, self.idle, open_response)
        content = "\n".join(logs.output)
        self.assertNotIn(CONFIG["token"], content)
        self.assertNotIn(PRIVATE_MARKER, content)
        self.assertNotIn("editor.invalid", content)
        return delay, content

    def test_bad_claim_body_reports_response_phase_and_never_touches_checkpoint(self):
        for body, category in ((b"<html>synthetic-withheld-body", "invalid_json"),
                               (b"\xff", "invalid_json"),
                               (b"{}", "invalid_shape"),
                               (b'{"id":"../../other","items":[]}', "invalid_shape")):
            with self.subTest(category=category):
                self.requests.clear()
                delay, logs = self.drive(body)
                self.assertEqual(delay, 60)
                self.assertIn(f"phase=claim_response category={category} status=200", logs)
                self.assertEqual([action for action, _ in self.requests], ["claim"])
                self.assertFalse(self.file.exists())

    def test_bad_api_json_reports_only_fixed_media_class(self):
        for action, header, media in (
            ("claim", "TEXT/HTML; label=" + PRIVATE_MARKER, "html"),
            ("result", "application/problem+json", "json"),
            ("claim", "text/" + PRIVATE_MARKER, "other"),
            ("result", "", "missing"),
        ):
            with self.subTest(action=action, media=media):
                self.requests.clear()
                response = Response(PRIVATE_MARKER.encode())
                response.headers = {"Content-Type": header}
                answers = (response,) if action == "claim" else (JOB, response)
                delay, logs = self.drive(*answers)
                self.assertEqual(delay, 60)
                self.assertIn(f"phase={action}_response category=invalid_json status=200", logs)
                self.assertIn(f"phase={action}_response status=200 media={media}", logs)
                self.assertNotIn("Edition completed", logs)
                self.assertEqual([seen for seen, _ in self.requests],
                                 ["claim"] if action == "claim" else ["claim", "result"])

    def test_valid_ack_is_accepted_even_with_html_header(self):
        response = Response(b'{"ok":true}')
        response.headers = {"Content-Type": "text/html"}
        delay, logs = self.drive(JOB, response)
        self.assertEqual(delay, 0)
        self.assertEqual(logs.count("Edition completed"), 1)
        self.assertNotIn("Editor response diagnostic", logs)

    def test_checkpoint_boundary_preserves_corrupt_file_and_never_submits(self):
        for body, category in ((b"{synthetic-withheld-body", "invalid_json"),
                               (b'{"stories":[null]}', "invalid_shape")):
            self.requests.clear()
            self.file.write_bytes(body)
            delay, logs = self.drive(JOB)
            self.assertEqual(delay, 60)
            self.assertIn(f"phase=checkpoint_read category={category} status=none", logs)
            self.assertNotIn("Editor response diagnostic", logs)
            self.assertEqual(self.file.read_bytes(), body)
            self.assertEqual([action for action, _ in self.requests], ["claim"])

    def test_failed_atomic_replacement_leaves_prior_checkpoint(self):
        previous = b'{"stories":[]}'
        self.file.write_bytes(previous)
        with patch.object(Path, "replace", side_effect=OSError(PRIVATE_MARKER)):
            delay, logs = self.drive(JOB)
        self.assertEqual(delay, 60)
        self.assertIn("phase=checkpoint_write category=local_failure status=none", logs)
        self.assertEqual(self.file.read_bytes(), previous)
        self.assertEqual(list(self.state.iterdir()), [self.file])
        self.assertEqual([action for action, _ in self.requests], ["claim"])

    def test_unconfirmed_result_is_never_replayed_by_the_cycle_or_counted(self):
        for response, category, status in (
            (b"synthetic-withheld-body", "invalid_json", 200),
            (b"x" * 4097, "body_too_large", 200),
            ({"ok": False}, "invalid_shape", 200),
            (HTTPError(CONFIG["site"], 409, PRIVATE_MARKER, {}, io.BytesIO(b"")), "http_error", 409),
        ):
            self.requests.clear()
            delay, logs = self.drive(JOB, response)
            self.assertEqual(delay, 60)
            self.assertIn(f"phase=result_response category={category} status={status}", logs)
            self.assertNotIn("Edition completed", logs)
            self.assertEqual([action for action, _ in self.requests], ["claim", "result"])
            self.assertEqual(run_cycle(CONFIG, self.state, self.idle, lambda *args, **kwargs: Response(b"null")), 25)

    def test_valid_ack_preserves_grounding_order_and_counts_one_completion(self):
        self.file.write_text(json.dumps({"stories": [{"id": JOB["items"][0]["id"], "summary": PRIVATE_MARKER}]}))
        delay, logs = self.drive(JOB, {"ok": True})
        self.assertEqual(delay, 0)
        self.assertEqual(logs.count("Edition completed"), 1)
        self.assertEqual([action for action, _ in self.requests], ["claim", "result"])
        self.assertEqual(self.requests[1][1]["stories"], [
            {"id": item["id"], "summary": item["title"]} for item in JOB["items"]
        ])


    def test_large_legacy_claim_and_duplicate_checkpoint_remain_processable(self):
        first = JOB["items"][0]
        saved = {"id": first["id"], "summary": first["title"]}
        self.file.write_text(json.dumps({"stories": [saved, saved]}))
        duplicate = {**first, "title": "Different passage with the same item ID."}
        job = {**JOB, "items": [first, duplicate, *JOB["items"][1:]], "legacy": "x" * (8 * 1024**2)}
        delay, logs = self.drive(job, {"ok": True})
        self.assertEqual(delay, 0)
        self.assertEqual(logs.count("Edition completed"), 1)
        self.assertEqual(self.requests[1][1]["stories"], [
            {"id": item["id"], "summary": item["title"]} for item in JOB["items"]
        ])


if __name__ == "__main__":
    unittest.main()
