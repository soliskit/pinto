"""Offline tests for the gate scripts that run in this repository."""

import contextlib
import inspect
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import check_pr_description
import check_pr_title
import identity_check
import run_title_check

SCRIPTS = Path(__file__).resolve().parent
TEMPLATE = (SCRIPTS.parent / "pull_request_template.md").read_text()
IDENT = "David Solis <doze.inept.0n@icloud.com> 1700000000 -0800"


def filled_body(old="", new=""):
    """The template with every prompt answered, then one edit by the test."""
    text = TEMPLATE
    text = text.replace("* [ ] **No Class Needed:**", "* [x] **No Class Needed:**")
    for label in check_pr_description.QUESTIONS:
        text = text.replace("* **" + label + ":**", "* **" + label + ":** No.")
    text = text.replace(
        "## What this changes\n", "## What this changes\nFixes a typo.\n", 1
    )
    return text.replace(old, new) if old else text


class TitleCheck(unittest.TestCase):
    def test_plain_title_passes(self):
        self.assertEqual(check_pr_title.check("Fix the typo"), [])

    def test_leading_bracket_tag_fails(self):
        self.assertEqual(len(check_pr_title.check("[CI] Fix the typo")), 1)

    def test_bracket_later_in_title_passes(self):
        self.assertEqual(check_pr_title.check("Fix the [CI] typo"), [])


class DescriptionCheck(unittest.TestCase):
    def errors(self, body):
        if "changed_paths" in inspect.signature(check_pr_description.check).parameters:
            return check_pr_description.check(body, [], TEMPLATE)
        return check_pr_description.check(body, TEMPLATE)

    def test_untouched_template_fails(self):
        self.assertNotEqual(self.errors(TEMPLATE), [])

    def test_answered_template_passes(self):
        self.assertEqual(self.errors(filled_body()), [])

    def test_unanswered_prompt_fails(self):
        body = filled_body().replace("* **Gates:** No.", "* **Gates:**")
        self.assertIn("Replace the Gates prompt with an answer.", self.errors(body))

    def test_no_class_selected_fails(self):
        body = filled_body().replace("* [x] **No Class", "* [ ] **No Class")
        self.assertIn("Select one or more recognized classes.", self.errors(body))

    def test_no_class_needed_cannot_combine(self):
        body = filled_body().replace("* [ ] **Refactor:**", "* [x] **Refactor:**")
        self.assertIn(
            "No Class Needed cannot be combined with another class.",
            self.errors(body),
        )

    def test_repeated_class_fails(self):
        body = filled_body()
        line = next(x for x in body.splitlines() if x.startswith("* [x] **No Class"))
        self.assertIn(
            "Do not repeat a selected class.",
            self.errors(body.replace(line, line + "\n" + line)),
        )

    def test_code_fence_fails(self):
        body = filled_body("Fixes a typo.", "Fixes a typo.\n```\ncode\n```")
        self.assertIn(
            "Code fences are not supported in the required description.",
            self.errors(body),
        )

    def test_html_element_fails(self):
        body = filled_body("Fixes a typo.", "Fixes a <b>typo</b>.")
        self.assertIn(
            "HTML elements are not supported in the required description.",
            self.errors(body),
        )

    def test_unclosed_comment_fails(self):
        body = filled_body("Fixes a typo.", "Fixes a typo. -->")
        self.assertIn(
            "Close every HTML comment before the required description.",
            self.errors(body),
        )

    def test_nested_heading_fails(self):
        body = filled_body("Fixes a typo.", "### Detail\nFixes a typo.")
        self.assertIn(
            "Nested headings are not supported in the required description.",
            self.errors(body),
        )

    def test_missing_section_fails(self):
        body = filled_body().replace("## Class", "## Kind")
        self.assertIn("Keep exactly one Class section.", self.errors(body))


class FakeApi:
    """A GitHub API double: serves one open PR and records every write."""

    def __init__(self, title="Fix the typo", head="a" * 40, state="open"):
        self.pr = {
            "number": 7,
            "state": state,
            "title": title,
            "head": {"sha": head},
            "base": {"ref": "main", "repo": {"full_name": "acme/repo"}},
        }
        self.posts = []

    def __call__(self, method, path, payload=None):
        if method == "POST":
            self.posts.append((path, payload))
            return {}
        if "/pulls?" in path:
            return [self.pr]
        return self.pr


class TitleAdapter(unittest.TestCase):
    def test_good_title_posts_success_to_event_commit(self):
        api = FakeApi()
        self.assertEqual(run_title_check.run(api, "acme/repo", 7, "a" * 40), [])
        path, payload = api.posts[-1]
        self.assertEqual(path, "/repos/acme/repo/statuses/" + "a" * 40)
        self.assertEqual(payload["state"], "success")

    def test_tagged_title_posts_failure(self):
        api = FakeApi(title="[CI] Fix")
        errors = run_title_check.run(api, "acme/repo", 7, "a" * 40)
        self.assertEqual(len(errors), 1)
        self.assertEqual(api.posts[-1][1]["state"], "failure")

    def test_head_that_is_not_the_event_commit_posts_error(self):
        api = FakeApi(head="b" * 40)
        with self.assertRaises(ValueError):
            run_title_check.run(api, "acme/repo", 7, "a" * 40)
        self.assertEqual([p[1]["state"] for p in api.posts], ["error"])

    def test_closed_pr_posts_error(self):
        api = FakeApi(state="closed")
        with self.assertRaises(ValueError):
            run_title_check.run(api, "acme/repo", 7, "a" * 40)
        self.assertEqual([p[1]["state"] for p in api.posts], ["error"])

    def test_other_base_branch_posts_error(self):
        api = FakeApi()
        api.pr["base"]["ref"] = "dev"
        with self.assertRaises(ValueError):
            run_title_check.run(api, "acme/repo", 7, "a" * 40)
        self.assertEqual([p[1]["state"] for p in api.posts], ["error"])


class CommitCheck(unittest.TestCase):
    def problems(self, head, message="Fix\n"):
        return identity_check.check_commit("c" * 40, head + "\n\n" + message)

    def test_required_identity_passes(self):
        head = "author " + IDENT + "\ncommitter " + IDENT
        self.assertEqual(self.problems(head), [])

    def test_wrong_committer_fails(self):
        head = "author " + IDENT + "\ncommitter Someone <s@example.invalid> 1 +0000"
        self.assertEqual([p[1] for p in self.problems(head)], ["committer"])

    def test_duplicate_author_header_fails(self):
        head = "author " + IDENT + "\nauthor " + IDENT + "\ncommitter " + IDENT
        self.assertEqual([p[1] for p in self.problems(head)], ["author"])

    def test_trailing_text_after_timezone_fails(self):
        head = "author " + IDENT + " x\ncommitter " + IDENT
        self.assertEqual([p[1] for p in self.problems(head)], ["author"])

    def test_agent_marker_in_message_fails(self):
        head = "author " + IDENT + "\ncommitter " + IDENT
        message = "Fix\n\nCo-authored-by: A <a@b.c>\n"
        self.assertEqual([p[1] for p in self.problems(head, message)], ["message"])

    @unittest.skipUnless(
        hasattr(identity_check, "decode_utf8"), "this copy has no decode helper"
    )
    def test_invalid_utf8_is_refused_with_a_message(self):
        out = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stdout(out):
            identity_check.decode_utf8(b"\xff", "commit abc")
        self.assertIn("commit abc is not valid UTF-8", out.getvalue())


class IdentityScript(unittest.TestCase):
    """Runs the script against a real throwaway repository."""

    def git(self, repo, *args, name="David Solis", email="doze.inept.0n@icloud.com"):
        env = dict(
            os.environ,
            GIT_AUTHOR_NAME=name,
            GIT_AUTHOR_EMAIL=email,
            GIT_COMMITTER_NAME=name,
            GIT_COMMITTER_EMAIL=email,
        )
        return subprocess.run(
            ["git", "-C", repo, *args],
            check=True,
            capture_output=True,
            text=True,
            env=env,
        ).stdout.strip()

    def run_script(self, repo, before, after):
        return subprocess.run(
            [sys.executable, str(SCRIPTS / "identity_check.py"), before, after],
            cwd=repo,
            capture_output=True,
            text=True,
            check=False,
        )

    def make_repo(self, directory):
        self.git(directory, "init", "-q", "-b", "main")
        Path(directory, "a").write_text("a")
        self.git(directory, "add", "a")
        self.git(directory, "commit", "-q", "-m", "base")
        return self.git(directory, "rev-parse", "HEAD")

    def commit(self, directory, **who):
        Path(directory, "b").write_text("b")
        self.git(directory, "add", "b")
        self.git(directory, "commit", "-q", "-m", "next", **who)
        return self.git(directory, "rev-parse", "HEAD")

    def test_commit_by_the_owner_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            before = self.make_repo(directory)
            after = self.commit(directory)
            result = self.run_script(directory, before, after)
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_commit_by_someone_else_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            before = self.make_repo(directory)
            after = self.commit(directory, name="Other", email="o@example.invalid")
            result = self.run_script(directory, before, after)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAILED", result.stdout)

    def test_no_new_commits_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            before = self.make_repo(directory)
            result = self.run_script(directory, before, before)
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_ref_deletion_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            before = self.make_repo(directory)
            result = self.run_script(directory, before, "0" * 40)
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == "__main__":
    unittest.main()
