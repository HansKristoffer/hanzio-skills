#!/usr/bin/env python3
"""Save a pull request review on GitHub as a pending review, or submit it.

Usage:
    python3 -I post-review.py <review.json> [--submit comment|approve|request-changes]
                              [--repo OWNER/REPO] [--footer TEXT] [--model NAME]
                              [--dry-run] [--json]

review.json:
    {
      "pr": 123,
      "head": "<the head sha the review was written against>",
      "model": "<optional model name for the fallback attribution footer>",
      "body": "<the summary>",
      "footer": "<optional single-line attribution footer placed at the very bottom>",
      "comments": [
        {"path": "src/a.ts", "line": 42, "startLine": 40, "side": "RIGHT", "body": "..."}
      ]
    }

    side is RIGHT (the new version of the file, the default) or LEFT (a removed line).
    startLine is optional and makes the comment span startLine..line.

Without --submit the review is saved as pending: only the account that `gh` is signed
in as sees it, and that person submits or discards it on the PR's Files changed tab.

GitHub refuses a whole review when one comment sits on a line outside the PR's diff,
so each comment is checked against the diff first. One that cannot be anchored is
moved into the summary under its path and line. A span that leaves its hunk is cut
down to its last line. A clickable suggestion must keep its entire range on the
new side of one hunk. Otherwise the script stops before sending the review.

A footer from --footer or review.json's "footer" is placed at the very bottom after
any moved comments. When omitted and the summary has no attribution footer, a small
`<sub>*Via <model> on behalf of <login>*</sub>` line is appended (--model overrides
review.json's "model"; falls back to "AI" and the signed-in `gh` login).

--dry-run prints the request body and writes nothing.

--json prints the saved or submitted review as one line on stdout, for a caller that
records it:
    {"state": "PENDING", "id": 123, "url": "<html_url>", "inline": 3, "summary": 0}
inline counts the comments anchored to the diff, summary the ones moved into the body.

Exit codes:
    0  saved, submitted, or printed by --dry-run
    1  GitHub refused a request
    2  bad usage or bad review.json
    3  the PR's head is no longer the one in review.json
    4  this account already has a pending review on the PR (it is left untouched)

Needs `gh`, signed in.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile

EVENTS = {"comment": "COMMENT", "approve": "APPROVE", "request-changes": "REQUEST_CHANGES"}
HUNK = re.compile(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")
SUGGESTION = re.compile(r"^[ \t]*(?:`{3,}|~{3,})[ \t]*suggestion\b", re.MULTILINE)
ATTRIBUTION_FOOTER = re.compile(
    r"<sub>[^\r\n]*\bon behalf of\b[^\r\n]*</sub>",
    re.IGNORECASE,
)
TRAILING_SUB_BLOCK = re.compile(
    r"(?:\A|\r?\n[ \t]*\r?\n)"
    r"((?:<sub>[^\r\n]*</sub>[ \t]*(?:<br\s*/?>)?[ \t]*\r?\n)*"
    r"<sub>[^\r\n]*</sub>[ \t]*)$",
    re.IGNORECASE,
)


class Stop(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code


def gh(*args: str) -> str:
    try:
        done = subprocess.run(["gh", *args], capture_output=True, text=True, check=False)
    except FileNotFoundError:
        raise Stop(1, "gh is not installed") from None
    if done.returncode != 0:
        raise Stop(1, f"gh {' '.join(args[:3])} failed: {done.stderr.strip() or done.stdout.strip()}")
    return done.stdout


def documents(text: str) -> list:
    """Every JSON document in `gh api --paginate` output, which prints one per page."""
    decoder = json.JSONDecoder()
    found = []
    position = 0
    while position < len(text):
        if text[position].isspace():
            position += 1
            continue
        value, position = decoder.raw_decode(text, position)
        found.append(value)
    return found


def pages(path: str) -> list:
    return [item for page in documents(gh("api", "--paginate", path)) for item in page]


def check_head(pull: str, expected: str) -> str:
    head = json.loads(gh("api", pull))["head"]["sha"]
    if not head.startswith(expected):
        raise Stop(3, f"the head moved from {expected[:12]} to {head[:12]}; review the new commits first")
    return head


def commentable(patch: str) -> dict[tuple[str, int], int]:
    """Each (side, line) GitHub accepts a comment on, mapped to the number of its hunk."""
    lines: dict[tuple[str, int], int] = {}
    hunk = -1
    old = new = 0
    for raw in patch.split("\n"):
        start = HUNK.match(raw)
        if start:
            hunk += 1
            old, new = int(start.group(1)), int(start.group(2))
        elif hunk < 0 or raw == "" or raw.startswith("\\"):
            continue
        elif raw.startswith("+"):
            lines[("RIGHT", new)] = hunk
            new += 1
        elif raw.startswith("-"):
            lines[("LEFT", old)] = hunk
            old += 1
        else:
            lines[("RIGHT", new)] = hunk
            lines[("LEFT", old)] = hunk
            old += 1
            new += 1
    return lines


def read_review(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as handle:
            review = json.load(handle)
    except (OSError, ValueError) as error:
        raise Stop(2, f"cannot read {path}: {error}") from None

    def need(condition: bool, message: str) -> None:
        if not condition:
            raise Stop(2, f"{path}: {message}")

    need(isinstance(review, dict), "must be a JSON object")
    need(isinstance(review.get("pr"), int), '"pr" must be the PR number')
    need(isinstance(review.get("head"), str) and len(review["head"]) >= 7, '"head" must be the reviewed commit sha')
    model = review.get("model")
    need(model is None or isinstance(model, str), '"model" must be a string')
    review["model"] = " ".join(model.split()) if isinstance(model, str) and model.strip() else None
    review.setdefault("body", "")
    review.setdefault("footer", "")
    review.setdefault("comments", [])
    need(isinstance(review["body"], str), '"body" must be a string')
    need(isinstance(review["footer"], str), '"footer" must be a string')
    need(isinstance(review["comments"], list), '"comments" must be a list')
    for index, comment in enumerate(review["comments"]):
        where = f"comments[{index}]"
        need(isinstance(comment, dict), f"{where} must be an object")
        need(isinstance(comment.get("path"), str) and comment["path"], f"{where}.path is missing")
        need(isinstance(comment.get("line"), int) and comment["line"] >= 1, f"{where}.line must be a line number")
        need(isinstance(comment.get("body"), str) and comment["body"].strip(), f"{where}.body is empty")
        need(comment.setdefault("side", "RIGHT") in ("RIGHT", "LEFT"), f"{where}.side must be RIGHT or LEFT")
        start = comment.get("startLine")
        need(start is None or (isinstance(start, int) and 1 <= start <= comment["line"]), f"{where}.startLine must be a line number at or before line")
    need(review["body"].strip() or review["comments"], "has neither a body nor comments")
    return review


def place(comments: list[dict], patches: dict[str, str]) -> tuple[list[dict], list[dict], list[str]]:
    """Split the comments into those GitHub will anchor and those that go in the body."""
    inline, loose, notes = [], [], []
    anchors = {path: commentable(patch) for path, patch in patches.items()}
    for comment in comments:
        path, line, side = comment["path"], comment["line"], comment["side"]
        lines = anchors.get(path, {})
        hunk = lines.get((side, line))
        start = comment.get("startLine") or line
        same_hunk = hunk is not None and lines.get((side, start)) == hunk
        if SUGGESTION.search(comment["body"]) and (side != "RIGHT" or not same_hunk):
            span = f"{start}-{line}" if start != line else str(line)
            raise Stop(2, f"{path}:{span}: anchor the entire suggestion in one RIGHT hunk or describe the fix in prose")
        if hunk is None:
            loose.append(comment)
            reason = "is outside the diff" if path in anchors else "has no diff to comment on"
            notes.append(f"{path}:{line} {reason}; moved into the summary")
            continue
        placed = {"path": path, "line": line, "side": side, "body": comment["body"]}
        if start != line:
            if same_hunk:
                placed["start_line"] = start
                placed["start_side"] = side
            else:
                notes.append(f"{path}:{start}-{line} leaves its hunk; anchored on line {line} only")
        inline.append(placed)
    return inline, loose, notes


def split_trailing_footer(body: str) -> tuple[str, str]:
    """Separate a trailing `<sub>...</sub>` footer block so loose comments sit above it."""
    trimmed = body.rstrip()
    match = TRAILING_SUB_BLOCK.search(trimmed)
    if not match:
        return trimmed, ""
    return trimmed[: match.start()].rstrip(), match.group(1).rstrip()


def current_login() -> str:
    who = gh("api", "user", "--jq", ".login").strip()
    if not who:
        raise Stop(1, "gh api user returned an empty login")
    return who


def format_body(body: str, loose: list[dict], footer: str = "", model: str | None = None) -> str:
    explicit_footer = footer.strip()
    if explicit_footer:
        clean_body = body.rstrip()
        if clean_body.endswith(explicit_footer):
            clean_body = clean_body[: -len(explicit_footer)].rstrip()
        parts = [clean_body] if clean_body.strip() else []
        for comment in loose:
            parts.append(f"---\n\n**`{comment['path']}:{comment['line']}`** (outside the changed lines)\n\n{comment['body'].strip()}")
        parts.append(explicit_footer)
        return "\n\n".join(parts)

    main, trailing = split_trailing_footer(body)
    parts = [main] if main else []
    for comment in loose:
        parts.append(f"---\n\n**`{comment['path']}:{comment['line']}`** (outside the changed lines)\n\n{comment['body'].strip()}")
    if not ATTRIBUTION_FOOTER.search(body):
        via = f"<sub>*Via {model or 'AI'} on behalf of {current_login()}*</sub>"
        if trailing:
            trailing = f"{re.sub(r'(?:<br\s*/?>[ \t]*)+$', '', trailing, flags=re.IGNORECASE).rstrip()}<br>\n{via}"
        else:
            trailing = via
    if trailing:
        parts.append(trailing)
    return "\n\n".join(parts)


def run(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("review")
    parser.add_argument("--submit", choices=sorted(EVENTS))
    parser.add_argument("--repo")
    parser.add_argument("--footer")
    parser.add_argument("--model")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("-h", "--help", action="store_true")
    try:
        args = parser.parse_args(argv)
    except SystemExit:
        return 2
    if args.help:
        print(__doc__.strip(), file=sys.stderr)
        return 2

    review = read_review(args.review)
    repo = args.repo or gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner").strip()
    pull = f"repos/{repo}/pulls/{review['pr']}"

    head = check_head(pull, review["head"])

    if any(item.get("state") == "PENDING" for item in pages(f"{pull}/reviews")):
        raise Stop(4, "this account already has a pending review on the PR; submit or discard it on GitHub first")

    patches = {item["filename"]: item["patch"] for item in pages(f"{pull}/files") if item.get("patch")}
    inline, loose, notes = place(review["comments"], patches)
    footer = args.footer if args.footer is not None else review["footer"]
    cli_model = " ".join(args.model.split()) if args.model and args.model.strip() else None
    model = cli_model or review["model"]
    payload: dict = {"commit_id": head, "body": format_body(review["body"], loose, footer, model), "comments": inline}
    if args.submit:
        payload["event"] = EVENTS[args.submit]

    for note in notes:
        print(f"post-review: {note}", file=sys.stderr)
    if args.dry_run:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0

    handle, request = tempfile.mkstemp(prefix="post-review-", suffix=".json")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as out:
            json.dump(payload, out, ensure_ascii=False)
        # A push can land while reviews and files paginate. Check the full
        # pinned SHA again and keep commit_id pinned across the final request.
        check_head(pull, head)
        posted = json.loads(gh("api", "--method", "POST", f"{pull}/reviews", "--input", request))
    finally:
        os.unlink(request)

    state = posted.get("state", "?")
    if args.json:
        saved = {"state": state, "id": posted.get("id"), "url": posted.get("html_url", ""), "inline": len(inline), "summary": len(loose)}
        print(json.dumps(saved))
        return 0

    print(f"post-review: {state}, {len(inline)} inline, {len(loose)} in the summary")
    if state == "PENDING":
        print(f"post-review: yours to submit at https://github.com/{repo}/pull/{review['pr']}/files")
    else:
        print(f"post-review: {posted.get('html_url', '')}")
    return 0


def main() -> int:
    try:
        return run(sys.argv[1:])
    except Stop as stop:
        print(f"post-review: {stop}", file=sys.stderr)
        return stop.code


if __name__ == "__main__":
    sys.exit(main())
