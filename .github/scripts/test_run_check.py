"""Tests for run_check, the trusted-base adapter behind the description gate."""

import unittest
from pathlib import Path

import run_check

SCRIPTS = Path(__file__).resolve().parent
TEMPLATE = (SCRIPTS.parent / "pull_request_template.md").read_text()
QUESTIONS = ("Behavior", "Protection", "Gates", "Description")

REPO = "acme/repo"
NUMBER = 7
HEAD = "a" * 40


def answered_body():
    """The required template with every prompt answered."""
    text = TEMPLATE
    text = text.replace("* [ ] **No Class Needed:**", "* [x] **No Class Needed:**")
    for label in QUESTIONS:
        text = text.replace("* **" + label + ":**", "* **" + label + ":** No.")
    return text.replace(
        "## What this changes\n", "## What this changes\nFixes a typo.\n", 1
    )


def make_pr(head=HEAD, body=None, changed_files=1):
    return {
        "number": NUMBER,
        "state": "open",
        "head": {"sha": head},
        "base": {"ref": "main", "repo": {"full_name": REPO}},
        "body": answered_body() if body is None else body,
        "changed_files": changed_files,
    }


class Api:
    """A GitHub API double: serves one open PR and records every status post."""

    def __init__(self, pr=None, files=None, versions=None):
        self.pr = make_pr() if pr is None else pr
        self.files = [{"filename": "src/app.js"}] if files is None else files
        self.versions = versions
        self.posts = []

    def __call__(self, method, path, payload=None):
        if method == "POST":
            self.posts.append((path, payload))
            return {}
        if "/files?" in path:
            return self.files
        if "/pulls?" in path:
            return [
                {"number": self.pr["number"], "head": {"sha": self.pr["head"]["sha"]}}
            ]
        if self.versions is not None:
            return next(self.versions)
        return self.pr


class RunCheck(unittest.TestCase):
    def test_valid_description_posts_pending_then_success(self):
        api = Api()
        self.assertEqual(run_check.run(api, REPO, NUMBER, TEMPLATE, HEAD), [])
        states = [payload["state"] for _, payload in api.posts]
        self.assertEqual(states, ["pending", "success"])
        for path, _ in api.posts:
            self.assertEqual(path, "/repos/" + REPO + "/statuses/" + HEAD)

    def test_invalid_description_posts_failure(self):
        pr = make_pr(body=answered_body().replace("Fixes a typo.\n", "", 1))
        api = Api(pr=pr)
        self.assertNotEqual(run_check.run(api, REPO, NUMBER, TEMPLATE, HEAD), [])
        self.assertEqual(api.posts[-1][1]["state"], "failure")

    def test_changed_file_count_mismatch_posts_error(self):
        api = Api(pr=make_pr(changed_files=2))
        with self.assertRaisesRegex(ValueError, "Incomplete or drifting"):
            run_check.run(api, REPO, NUMBER, TEMPLATE, HEAD)
        self.assertEqual(api.posts[-1][1]["state"], "error")

    def test_pr_changed_during_read_posts_error(self):
        pr = make_pr()
        changed = dict(pr, body=answered_body() + "\nEdited.\n")
        api = Api(pr=pr, versions=iter([pr] * 5 + [changed] * 5))
        with self.assertRaisesRegex(ValueError, "changed"):
            run_check.run(api, REPO, NUMBER, TEMPLATE, HEAD)
        self.assertEqual(api.posts[-1][1]["state"], "error")

    def test_recovery_posts_to_expected_commit(self):
        expected = "c" * 40
        api = Api(pr=make_pr(head=expected))
        errors = run_check.run(
            api, REPO, NUMBER, TEMPLATE, "b" * 40, expected_sha=expected
        )
        self.assertEqual(errors, [])
        self.assertTrue(api.posts)
        for path, _ in api.posts:
            self.assertEqual(path, "/repos/" + REPO + "/statuses/" + expected)

    def test_recovery_head_mismatch_posts_error_to_expected(self):
        expected = "c" * 40
        api = Api()
        with self.assertRaisesRegex(ValueError, "differs from the expected commit"):
            run_check.run(api, REPO, NUMBER, TEMPLATE, "b" * 40, expected_sha=expected)
        self.assertEqual(api.posts[0][0], "/repos/" + REPO + "/statuses/" + expected)
        self.assertEqual(api.posts[0][1]["state"], "pending")
        self.assertEqual(api.posts[-1][1]["state"], "error")


if __name__ == "__main__":
    unittest.main()
