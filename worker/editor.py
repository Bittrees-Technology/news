#!/usr/bin/env python3
"""Outbound-only public-news editor. Holds no account, database or mail authority."""

import fcntl
from http.client import HTTPException
import json
import logging
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from excerpt_selection import select_excerpt
from idle_polling import IdlePolling


class EditorFailure(Exception):
    def __init__(self, category, status=None):
        self.category = category
        self.status = status


def decode_json(stream, limit=None, status=None):
    try:
        if limit is None:
            return json.load(stream)
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise EditorFailure("body_too_large", status)
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise EditorFailure("invalid_json", status) from None


def response_media_class(response):
    headers = getattr(response, "headers", None)
    if headers is None:
        return "missing"
    content_type = headers.get("Content-Type", "").partition(";")[0].strip().lower()
    if not content_type:
        return "missing"
    if content_type in ("text/html", "application/xhtml+xml"):
        return "html"
    if content_type == "application/json" or re.fullmatch(r"application/[a-z0-9._-]{1,80}\+json", content_type):
        return "json"
    return "other"


def api(config, action, data, open_response=urlopen):
    request = Request(config["site"] + "/api/editor/" + action, data=json.dumps(data).encode(),
                      headers={"Authorization": "Bearer " + config["token"], "Content-Type": "application/json"})
    try:
        with open_response(request, timeout=60) as response:
            status = response.status
            # A legacy source job has no server-enforced claim byte ceiling.
            try:
                value = decode_json(response, None if action == "claim" else 4096, status)
            except EditorFailure as error:
                if error.category == "invalid_json":
                    logging.warning("Editor response diagnostic: phase=%s_response status=%s media=%s",
                                    action, status, response_media_class(response))
                raise
    except HTTPError as error:
        status = error.code
        error.close()
        raise EditorFailure("http_error", status) from None
    except (URLError, OSError, HTTPException):
        raise EditorFailure("transport_error") from None
    if action == "claim":
        valid = value is None or (
            isinstance(value, dict) and isinstance(value.get("id"), str)
            and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9:_-]{0,49}", value["id"])
            and isinstance(value.get("items"), list)
            and all(isinstance(item, dict) and all(isinstance(item.get(key), str) for key in ("id", "title", "topic"))
                    and all(item.get(key) is None or isinstance(item[key], str) for key in ("excerpt", "summary"))
                    for item in value["items"][:24])
        )
    else:
        valid = isinstance(value, dict) and value.get("ok") is True
    if not valid:
        raise EditorFailure("invalid_shape", status)
    return value


def checkpoint(file):
    try:
        with file.open("rb") as stream:
            value = decode_json(stream, 256 * 1024)
    except FileNotFoundError:
        return []
    stories = value.get("stories") if isinstance(value, dict) else None
    if not isinstance(stories, list) or not all(
        isinstance(story, dict) and isinstance(story.get("id"), str) and isinstance(story.get("summary"), str)
        for story in stories
    ):
        raise EditorFailure("invalid_shape")
    return stories


def save_checkpoint(file, stories):
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=file.parent, prefix=".editor-", delete=False) as stream:
            temporary = Path(stream.name)
            json.dump({"stories": stories}, stream)
        temporary.replace(file)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def run_cycle(config, state, idle_polling, open_response=urlopen):
    """Run at most one claim and one submission. Return the next pause in seconds."""
    phase = "claim_response"
    try:
        job = api(config, "claim", {}, open_response)
        if job is None:
            return idle_polling.empty_delay()
        idle_polling.reset()
        phase = "checkpoint_read"
        file = state / (job["id"].replace(":", "-") + "-grounded.json")
        stories = checkpoint(file)
        phase = "curation"
        # Respect server ranking and keep only passages still in current evidence.
        by_id = {}
        for item in job["items"][:24]:
            by_id.setdefault(item["id"], item)
        chosen = list(by_id.values())
        accepted = {}
        for story in stories:
            item = by_id.get(story["id"])
            if item and " ".join(story["summary"].split()) in " ".join((item.get("excerpt") or item["title"]).split()):
                accepted.setdefault(story["id"], story)
        stories = list(accepted.values())
        for item in chosen:
            if item["id"] in accepted:
                continue
            text = select_excerpt(item)
            if len(text) < 10:
                continue
            stories.append({"id": item["id"], "summary": text})
            phase = "checkpoint_write"
            save_checkpoint(file, stories)
            logging.info("Prepared story %s of %s", len(stories), len(chosen))
            phase = "curation"
        brief = ("The Bittrees News desk selected " + str(len(stories)) + " source-linked stories across "
                 + ", ".join(dict.fromkeys(item["topic"] for item in chosen))
                 + ". Summaries retain source wording; follow each link for the full report.")
        phase = "result_response"
        api(config, "result", {"id": job["id"], "stories": stories, "brief": brief,
                               "model": "Bittrees grounded excerpt selector v2"}, open_response)
        logging.info("Edition completed %s", job["id"])
        return 0
    except Exception as error:
        category = error.category if isinstance(error, EditorFailure) else "local_failure"
        status = error.status if isinstance(error, EditorFailure) else None
        status_label = status if type(status) is int and 100 <= status <= 599 else "none"
        logging.warning("Editor operation failed: phase=%s category=%s status=%s", phase, category, status_label)
        return 60


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    config_path = Path(os.environ.get("NEWS_EDITOR_CONFIG", str(Path.home() / ".config/bittrees-news/editor.json")))
    config = json.loads(config_path.read_text())
    state = Path.home() / ".local/state/bittrees-news"
    state.mkdir(parents=True, exist_ok=True)
    idle_polling = IdlePolling(25, 60)
    with (state / "editor.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            delay = run_cycle(config, state, idle_polling)
            if delay:
                time.sleep(delay)


if __name__ == "__main__":
    main()
