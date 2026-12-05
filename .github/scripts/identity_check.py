"""identity_check.py - CI gate: fail loudly when a commit introduced by the
triggering event does not have the required author and committer identity.

Every commit introduced by the triggering event must carry exactly the
required name and required email as BOTH author and committer, on every
branch. A checked commit that fails either header fails the gate loudly;
there is no warning-only pass.

ADMISSION-ONLY SCOPE: only commits INTRODUCED by the triggering event are
judged (push: before..after; pull_request: base..head). History is NEVER
walked, and preserved historical authorship is never re-judged.
Classification is by ADMISSION, never by commit trailers or any
self-declared origin (forgeable signals). Commits newly introduced by a
future external contributor would fail this gate; allowing that is a
per-repo grant only the owner can give - this checker invents no allowlist.

RANGE CORRECTNESS: rev-list before..after includes the side commits of any
merged branch (a merge landing admits the merge plus the side-branch
commits; exactly the introduced set that must carry the required identity).
For ref creation (all-zero before) the range is
merge-base(default_branch, after)..after so new side commits are not
omitted; if no merge-base exists (unrelated history) the check FAILS
LOUDLY for manual review - fail-closed, never a silent history walk. If
the before object is unavailable (e.g. rewritten away), the range fails
and the check fails loudly - fail-closed.

Usage: identity_check.py <before> <after> [default_branch_ref]
Exit 0: all admitted commits verified. Exit 1: loud failure.
"""

from __future__ import annotations

import re
import subprocess
import sys
from typing import NoReturn

REQUIRED_NAME = "David Solis"
REQUIRED_EMAIL = "doze.inept.0n@icloud.com"
REQUIRED_HEADER = f"{REQUIRED_NAME} <{REQUIRED_EMAIL}> "
# Full-line anchor: a valid ident line is exactly
# "Name <email> <unix-ts> <+/-zzzz>" - prefix matching let trailing garbage
# after the timezone pass, and last-wins parsing ignored duplicate
# author/committer headers. Both now fail.
IDENT_LINE_RE = re.compile("^" + re.escape(REQUIRED_HEADER) + r"\d+ [+-]\d{4}$")
NULL_SHA = "0" * 40
# Minimum argv counts: script plus before/after, and plus the default branch
# ref when a ref creation must be bounded.
ARGS_RANGE = 3
ARGS_NEW_REF = 4
# A cat-file --batch header line is exactly "<sha> <type> <size>".
CAT_FILE_HEADER_PARTS = 3

# Agent-origin markers are refused in messages of admitted commits.
MARKER_RE = re.compile(
    r"co-authored-by|generated-with|noreply@anthropic|noreply@openai|"
    r"\bclaude\b|\bcursor\b|\bcopilot\b|\bchatgpt\b|\U0001F916",
    re.IGNORECASE,
)


def fail(why: str) -> NoReturn:
    print(f"identity-check FAILED: {why}")
    sys.exit(1)


def merge_base(base_ref: str, after: str) -> str:
    # merge-base has no stdin mode, so the boundary of the symmetric
    # difference base_ref...after stands in: its boundary commits are exactly
    # the merge bases. Dynamic revisions travel on stdin; argv stays literal.
    result = subprocess.run(
        ["/usr/bin/git", "rev-list", "--boundary", "--stdin"],
        input=f"{base_ref}...{after}\n",
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        fail(
            f"cannot run git rev-list --boundary {base_ref}...{after} "
            f"(rc={result.returncode}): {result.stderr[-300:]}"
        )
    lines = result.stdout.splitlines()
    if not lines:
        # An empty symmetric difference means both name the same commit, so
        # that commit is its own merge base and the range admits nothing.
        return after
    for line in lines:
        if line.startswith("-"):
            return line[1:]
    fail(
        f"no merge-base between {base_ref} and {after} (unrelated history "
        "on a new ref). Manual review required; refusing to walk history."
    )


def introduced_commits(before: str, after: str) -> list[str]:
    result = subprocess.run(
        ["/usr/bin/git", "rev-list", "--stdin"],
        input=f"{before}..{after}\n",
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        fail(
            f"cannot run git rev-list {before}..{after} "
            f"(rc={result.returncode}): {result.stderr[-300:]}"
        )
    return result.stdout.split()


def commit_objects(shas: list[str]) -> dict[str, str]:
    result = subprocess.run(
        ["/usr/bin/git", "cat-file", "--batch"],
        input="".join(f"{sha}\n" for sha in shas).encode("utf-8"),
        capture_output=True,
        check=False,
    )
    if result.returncode:
        fail(
            f"cannot run git cat-file --batch "
            f"(rc={result.returncode}): {result.stderr[-300:]!r}"
        )
    raw = result.stdout
    objects: dict[str, str] = {}
    cursor = 0
    for sha in shas:
        header_end = raw.find(b"\n", cursor)
        if header_end < 0:
            fail(f"git cat-file --batch ended before {sha}")
        header = raw[cursor:header_end].decode("utf-8")
        parts = header.split(" ")
        if (
            len(parts) != CAT_FILE_HEADER_PARTS
            or parts[0] != sha
            or parts[1] != "commit"
        ):
            fail(f"git cat-file --batch reported {header!r} for {sha}")
        size = int(parts[2])
        start = header_end + 1
        end = start + size
        if len(raw) < end + 1 or raw[end : end + 1] != b"\n":
            fail(f"git cat-file --batch truncated {sha}")
        objects[sha] = raw[start:end].decode("utf-8")
        cursor = end + 1
    return objects


def check_commit(sha: str, raw: str) -> list[tuple[str, str, str]]:
    head, _, message = raw.partition("\n\n")
    fields = {}
    counts = {"author": 0, "committer": 0}
    for line in head.splitlines():
        for key in ("author", "committer"):
            if line.startswith(key + " "):
                fields[key] = line[len(key) + 1 :]
                counts[key] += 1
    problems = []
    for key in ("author", "committer"):
        if counts[key] != 1:
            problems.append(
                (sha, key, f"{counts[key]} header lines (exactly one required)")
            )
        elif not IDENT_LINE_RE.match(fields[key]):
            problems.append((sha, key, fields[key]))
    if MARKER_RE.search(message):
        problems.append((sha, "message", "agent-origin marker"))
    return problems


def main() -> None:
    if len(sys.argv) < ARGS_RANGE:
        print(__doc__)
        sys.exit(2)
    before, after = sys.argv[1], sys.argv[2]
    if after == NULL_SHA:
        # Ref deletion introduces no commits; nothing to judge.
        print(
            f"identity-check passed: ref deletion ({before[:12]} -> null) "
            "introduces no commits"
        )
        sys.exit(0)
    if before == NULL_SHA:
        if len(sys.argv) < ARGS_NEW_REF:
            fail(
                "ref creation needs the default branch ref as argv[3] to "
                "bound the admission range"
            )
        before = merge_base(sys.argv[3], after)
        print(
            f"identity-check: new ref; admission range merge-base "
            f"{before[:12]}..{after[:12]}"
        )
    commits = introduced_commits(before, after)
    if not commits:
        print("identity-check passed: event introduces no new commits")
        sys.exit(0)
    objects = commit_objects(commits)
    offenders = []
    for sha in commits:
        offenders.extend(check_commit(sha, objects[sha]))
    if offenders:
        print(
            "identity-check FAILED: commits introduced without the required identity:"
        )
        for sha, what, got in offenders:
            print(f"  {sha}: {what} = {got!r}")
        print(f"required: author AND committer = {REQUIRED_NAME} <{REQUIRED_EMAIL}>")
        sys.exit(1)
    print(
        f"identity-check passed: {len(commits)} introduced commit(s), "
        "author and committer verified on each"
    )
    sys.exit(0)


if __name__ == "__main__":
    main()
