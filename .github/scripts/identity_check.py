#!/usr/bin/env python3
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
commits; exactly the introduced set that must carry the required identity). For ref creation (all-zero before) the range is
merge-base(default_branch, after)..after so new side commits are not
omitted; if no merge-base exists (unrelated history) the check FAILS
LOUDLY for manual review - fail-closed, never a silent history walk. If
the before object is unavailable (e.g. rewritten away), the range fails
and the check fails loudly - fail-closed.

Usage: identity_check.py <before> <after> [default_branch_ref]
Exit 0: all admitted commits verified. Exit 1: loud failure.
"""

import re
import subprocess
import sys

REQUIRED_NAME = "David Solis"
REQUIRED_EMAIL = "doze.inept.0n@icloud.com"
REQUIRED_HEADER = f"{REQUIRED_NAME} <{REQUIRED_EMAIL}> "
# Full-line anchor: a valid ident line is exactly
# "Name <email> <unix-ts> <+/-zzzz>" - prefix matching let trailing garbage
# after the timezone pass, and last-wins parsing ignored duplicate
# author/committer headers. Both now fail.
IDENT_LINE_RE = re.compile("^" + re.escape(REQUIRED_HEADER) + r"\d+ [+-]\d{4}$")
NULL_SHA = "0" * 40

# Agent-origin markers are refused in messages of admitted commits.
MARKER_RE = re.compile(
    r"co-authored-by|generated-with|noreply@anthropic|noreply@openai|"
    r"\bclaude\b|\bcursor\b|\bcopilot\b|\bchatgpt\b|\U0001F916",
    re.I,
)


def git(args, check=True):
    p = subprocess.run(["git", *args], capture_output=True, text=True)
    if check and p.returncode:
        print(
            f"identity-check FAILED: cannot run git {' '.join(args)} "
            f"(rc={p.returncode}): {p.stderr[-300:]}"
        )
        sys.exit(1)
    return p


def main():
    if len(sys.argv) < 3:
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
        if len(sys.argv) < 4:
            print(
                "identity-check FAILED: ref creation needs the default branch "
                "ref as argv[3] to bound the admission range"
            )
            sys.exit(1)
        base_ref = sys.argv[3]
        mb = git(["merge-base", base_ref, after], check=False)
        if mb.returncode or not mb.stdout.strip():
            print(
                f"identity-check FAILED: no merge-base between {base_ref} and "
                f"{after} (unrelated history on a new ref). Manual review "
                "required; refusing to walk history."
            )
            sys.exit(1)
        before = mb.stdout.strip()
        print(
            f"identity-check: new ref; admission range merge-base "
            f"{before[:12]}..{after[:12]}"
        )
    commits = git(["rev-list", f"{before}..{after}"]).stdout.split()
    if not commits:
        print("identity-check passed: event introduces no new commits")
        sys.exit(0)
    offenders = []
    for sha in commits:
        raw = git(["cat-file", "commit", sha]).stdout
        head, _, message = raw.partition("\n\n")
        fields = {}
        counts = {"author": 0, "committer": 0}
        for line in head.splitlines():
            for key in ("author", "committer"):
                if line.startswith(key + " "):
                    fields[key] = line[len(key) + 1 :]
                    counts[key] += 1
        for key in ("author", "committer"):
            if counts[key] != 1:
                offenders.append(
                    (sha, key, f"{counts[key]} header lines (exactly one required)")
                )
            elif not IDENT_LINE_RE.match(fields[key]):
                offenders.append((sha, key, fields[key]))
        if MARKER_RE.search(message):
            offenders.append((sha, "message", "agent-origin marker"))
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
