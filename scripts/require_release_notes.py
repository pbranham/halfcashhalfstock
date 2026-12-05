#!/usr/bin/env python3
"""Fail a publish unless release notes are present and real.

This is the one shared guard for Paul Branham's software. Upload, merge,
install, and pre-push hooks call it. There is no skip flag and no
environment variable that turns it off.

Modes:
  text --file PATH
      TestFlight / App Store notes. File must exist and contain real text
      (Apple's What to Test / What's New limit is 4000 characters).
  git-range --repo PATH --base SHA --head SHA
      The commits in (base, head] must add at least one non-empty line to a
      release-notes file (CHANGELOG, RELEASE_NOTES, WHATS_NEW, ...).
  git-push
      A git pre-push hook. Reads stdin hook lines and, for each update to a
      deploying branch of a publishing repo, runs git-range.
  vercel-ignore
      Vercel ignoreCommand. Exit 0 skips the deployment; exit 1 proceeds.
      On production, skips quietly when the commit range has no release notes
      (so a merge without notes never goes live, and Vercel does not send a
      failed-build email). Preview deploys are not gated.
  installer --file PATH
      Same rule as text, but no 4000-character cap (Mac / web notes files).

A repo is "publishing" when its tree looks like something that deploys or
ships: vercel.json, render.yaml, a root Dockerfile, TestFlight scripts,
Mac install-v*.sh, deploy_live.sh, and similar. Feature-branch pushes are
not blocked. Pushes to main/master/production/prod of a publishing repo are.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

# Apple's TestFlight / App Store "What to Test" / "What's New" cap.
APPLE_NOTES_MAX = 4000
# Short enough to stop "ok" / "n/a"; long enough for a real sentence.
MIN_TEXT_CHARS = 20

DEPLOY_BRANCHES = frozenset({"main", "master", "production", "prod"})

# Filenames (exact, case-insensitive) that count as release notes.
NOTES_NAMES = frozenset(
    {
        "changelog",
        "changelog.md",
        "changelog.rst",
        "changelog.txt",
        "changes",
        "changes.md",
        "release_notes",
        "release_notes.md",
        "release-notes.md",
        "releases.md",
        "whats_new",
        "whats_new.md",
        "whats-new.md",
        "what_to_test",
        "what_to_test.md",
        "what-to-test.md",
        "whatsnew.md",
        "changelog.json",
    }
)

# Path prefixes that also count (repo-relative, lowercased).
NOTES_PREFIXES = (
    "docs/changelog",
    "docs/release-notes",
    "docs/releases",
    "docs/whats-new",
    "docs/what-to-test",
    "mac/release_notes",
    "mac/changelog",
)

# Filename prefixes for TestFlight whats-new files, anywhere in the tree.
NOTES_FILE_PREFIXES = ("whats-new", "what-to-test")

PUBLISH_MARKERS = (
    "vercel.json",
    "render.yaml",
    "render.yml",
    "netlify.toml",
    "fly.toml",
    "wrangler.toml",
    "railway.toml",
    "railway.json",
    "northflank.yaml",
    "northflank.yml",
    "app/vercel.json",
    "scripts/deploy_live.sh",
    "ios/scripts/testflight.sh",
    "scripts/testflight.sh",
    "scripts/testflight-syne.sh",
    "scripts/testflight_metadata.sh",
)

PUBLISH_GLOBS_HINTS = (
    "testflight.sh",
    "testflight-syne.sh",
    "fastlane/fastfile",
)


class GuardError(Exception):
    """User-facing failure; exit 1 with the message."""


def _fail(msg: str) -> int:
    print(f"release-notes: {msg}", file=sys.stderr)
    return 1


def _ok(msg: str) -> int:
    print(f"release-notes: {msg}")
    return 0


def reject_bypass() -> None:
    """A skip/bypass flag is not a way through; say so if someone set one."""
    for name in (
        "SKIP_RELEASE_NOTES",
        "RELEASE_NOTES_SKIP",
        "BYPASS_RELEASE_NOTES",
        "NO_RELEASE_NOTES",
        "IGNORE_RELEASE_NOTES",
    ):
        if os.environ.get(name):
            raise GuardError(
                f"{name} is set, but release notes cannot be skipped. "
                "Unset it and add real notes."
            )


def _normalize_text(raw: str) -> str:
    return raw.strip()


def validate_notes_text(raw: str, *, apple_limit: bool) -> str:
    text = _normalize_text(raw)
    if not text:
        raise GuardError("release notes are empty")
    letters = sum(1 for c in text if c.isalpha())
    if letters < 10 or len(text) < MIN_TEXT_CHARS:
        raise GuardError(
            f"release notes are too short ({len(text)} characters). "
            "Write a real description of what changed."
        )
    lowered = text.lower()
    placeholders = {
        "tbd",
        "n/a",
        "na",
        "none",
        "todo",
        "placeholder",
        "coming soon",
        "no changes",
        "n/a.",
        "test",
        ".",
    }
    if lowered in placeholders:
        raise GuardError("release notes look like a placeholder, not a real description")
    if apple_limit and len(text) > APPLE_NOTES_MAX:
        raise GuardError(
            f"release notes are {len(text)} characters; Apple's limit is {APPLE_NOTES_MAX}"
        )
    return text


def validate_notes_file(path: Path, *, apple_limit: bool) -> str:
    if not path.is_file():
        raise GuardError(f"release notes file is missing: {path}")
    return validate_notes_text(path.read_text(encoding="utf-8", errors="replace"), apple_limit=apple_limit)


def is_notes_path(rel: str) -> bool:
    rel = rel.replace("\\", "/").lstrip("./")
    name = Path(rel).name.lower()
    lower = rel.lower()
    if name in NOTES_NAMES:
        return True
    if any(lower == p or lower.startswith(p + ".") or lower.startswith(p + "/") for p in NOTES_PREFIXES):
        return True
    if name.startswith(NOTES_FILE_PREFIXES) and name.endswith((".md", ".txt")):
        return True
    return False


def _git(repo: Path, *args: str, check: bool = True) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if check and result.returncode != 0:
        err = (result.stderr or result.stdout or "").strip() or f"exit {result.returncode}"
        raise GuardError(f"git {' '.join(args)} failed: {err}")
    return result.stdout


def repo_is_publishing(repo: Path, treeish: str | None = None) -> bool:
    """True if this repo ships or deploys software."""
    if treeish:
        listing = _git(repo, "ls-tree", "-r", "--name-only", treeish, check=False)
        paths = [p.strip() for p in listing.splitlines() if p.strip()]
    else:
        paths = []
        for dirpath, dirnames, filenames in os.walk(repo):
            rel_dir = os.path.relpath(dirpath, repo)
            # skip heavy / irrelevant trees
            dirnames[:] = [d for d in dirnames if d not in {".git", "node_modules", "dist", "build", ".next", "coverage", "target"}]
            for name in filenames:
                rel = name if rel_dir == "." else f"{rel_dir}/{name}"
                paths.append(rel.replace("\\", "/"))

    lower = {p.lower() for p in paths}
    for marker in PUBLISH_MARKERS:
        if marker.lower() in lower:
            return True
    if "dockerfile" in lower:
        return True
    for p in lower:
        base = Path(p).name
        if base in {"testflight.sh", "testflight-syne.sh"}:
            return True
        if p.endswith("/fastlane/fastfile") or p == "fastlane/fastfile":
            return True
        if base.startswith("install-v") and base.endswith(".sh") and "/mac/" in f"/{p}":
            return True
    return False


def _zero_sha(sha: str) -> bool:
    return not sha or set(sha) <= {"0"}


def added_note_lines(repo: Path, base: str, head: str) -> list[tuple[str, str]]:
    """Return (path, added_line) for release-notes files in (base, head]."""
    if _zero_sha(head):
        return []
    if _zero_sha(base):
        diff_args = ["diff-tree", "--no-commit-id", "-r", "-p", "--diff-filter=AM", head]
    else:
        # If base is not an ancestor (force push), still compare the two tips.
        diff_args = ["diff", "--no-ext-diff", "-p", "--diff-filter=AM", base, head]
    # List changed files first so we only inspect notes paths.
    if _zero_sha(base):
        names = _git(repo, "diff-tree", "--no-commit-id", "-r", "--name-only", "--diff-filter=AM", head, check=False)
    else:
        names = _git(repo, "diff", "--name-only", "--diff-filter=AM", base, head, check=False)
    note_files = [p.strip() for p in names.splitlines() if p.strip() and is_notes_path(p.strip())]
    if not note_files:
        return []
    if _zero_sha(base):
        patch = _git(repo, "diff-tree", "--no-commit-id", "-r", "-p", "--diff-filter=AM", head, "--", *note_files, check=False)
    else:
        patch = _git(repo, "diff", "--no-ext-diff", "-p", "--diff-filter=AM", base, head, "--", *note_files, check=False)
    found: list[tuple[str, str]] = []
    current = ""
    for line in patch.splitlines():
        if line.startswith("+++ b/"):
            current = line[6:]
            continue
        if line.startswith("+++ b/"):
            continue
        if not current:
            continue
        if line.startswith("+") and not line.startswith("+++"):
            added = line[1:].strip()
            if added and not added.startswith("#") and set(added) != {"-"}:
                found.append((current, added))
    return found


def check_git_range(repo: Path, base: str, head: str) -> list[tuple[str, str]]:
    added = added_note_lines(repo, base, head)
    if not added:
        raise GuardError(
            "this publish does not add a release-notes entry. "
            "Add a line to CHANGELOG.md (or RELEASE_NOTES.md / WHATS_NEW.md) "
            "that describes the change, then try again."
        )
    # The added text as a whole should look real.
    blob = "\n".join(line for _, line in added)
    validate_notes_text(blob, apple_limit=False)
    return added


def branch_from_ref(ref: str) -> str:
    for prefix in ("refs/heads/", "refs/remotes/origin/", "refs/remotes/"):
        if ref.startswith(prefix):
            name = ref[len(prefix):]
            if name.startswith("origin/"):
                name = name[len("origin/"):]
            return name
    return ref.rsplit("/", 1)[-1]


def is_deploy_branch(name: str) -> bool:
    return name in DEPLOY_BRANCHES


def check_git_push_line(repo: Path, local_ref: str, local_sha: str, remote_ref: str, remote_sha: str) -> str | None:
    """Return a pass message, or None if this line is not a publishing deploy push."""
    if _zero_sha(local_sha):
        return None  # branch delete
    branch = branch_from_ref(remote_ref or local_ref)
    if not is_deploy_branch(branch):
        return None
    if not repo_is_publishing(repo, local_sha):
        return None
    added = check_git_range(repo, remote_sha, local_sha)
    paths = ", ".join(sorted({p for p, _ in added}))
    return f"ok: {branch} adds release notes in {paths}"


def mode_text(args: argparse.Namespace) -> int:
    reject_bypass()
    if not args.file:
        raise GuardError(
            "What to Test / release notes file is required. "
            "Pass a file of real notes; an upload or publish without notes is not allowed."
        )
    text = validate_notes_file(Path(args.file), apple_limit=not args.no_apple_limit)
    return _ok(f"ok: {len(text)} characters in {args.file}")


def mode_installer(args: argparse.Namespace) -> int:
    reject_bypass()
    if not args.file:
        raise GuardError(
            "This installer needs a release-notes file (for example RELEASE_NOTES.md "
            "in the staged directory, or the repo CHANGELOG.md). Installs without notes are not allowed."
        )
    text = validate_notes_file(Path(args.file), apple_limit=False)
    return _ok(f"ok: {len(text)} characters in {args.file}")


def mode_git_range(args: argparse.Namespace) -> int:
    reject_bypass()
    repo = Path(args.repo or ".").resolve()
    if args.only_if_publishing and not repo_is_publishing(repo, args.head):
        print("release-notes: not a publishing repo; skipping")
        return 0
    added = check_git_range(repo, args.base, args.head)
    paths = ", ".join(sorted({p for p, _ in added}))
    return _ok(f"ok: release notes added in {paths}")


def mode_git_push(args: argparse.Namespace) -> int:
    reject_bypass()
    repo = Path(args.repo or _git(Path("."), "rev-parse", "--show-toplevel").strip()).resolve()
    lines = sys.stdin.read().splitlines()
    checked = 0
    for raw in lines:
        parts = raw.split()
        if len(parts) < 4:
            continue
        local_ref, local_sha, remote_ref, remote_sha = parts[:4]
        msg = check_git_push_line(repo, local_ref, local_sha, remote_ref, remote_sha)
        if msg:
            print(f"release-notes: {msg}")
            checked += 1
    if checked == 0:
        # Not a deploying-branch publish; allow.
        return 0
    return 0


def mode_vercel_ignore(args: argparse.Namespace) -> int:
    """Vercel ignoreCommand: exit 0 skips the deploy, exit 1 proceeds with the build.

    Production deploys with no release notes in the commit range are skipped
    quietly (no failed-build email). Previews are not gated. There is no skip
    flag: a bypass variable still cancels the production deploy.
    """
    env = os.environ.get("VERCEL_ENV", "")
    if env != "production":
        print(f"release-notes: VERCEL_ENV={env or 'unset'} is not production; building")
        return 1

    repo = Path(args.repo or ".").resolve()
    # Prefer the git toplevel so this works when Vercel root is a subfolder.
    top = _git(repo, "rev-parse", "--show-toplevel", check=False).strip()
    if top:
        repo = Path(top)

    try:
        reject_bypass()
    except GuardError as e:
        print(f"release-notes: {e}", file=sys.stderr)
        print("release-notes: production deploy cancelled (release notes cannot be skipped)")
        return 0

    head = (os.environ.get("VERCEL_GIT_COMMIT_SHA") or "").strip()
    if _zero_sha(head):
        head = _git(repo, "rev-parse", "HEAD", check=False).strip()
    if _zero_sha(head):
        print("release-notes: production deploy cancelled (cannot resolve HEAD to check notes)", file=sys.stderr)
        return 0

    base = (os.environ.get("VERCEL_GIT_PREVIOUS_SHA") or "").strip()
    if _zero_sha(base):
        # Deepen a shallow clone far enough to see the parent.
        shallow = _git(repo, "rev-parse", "--is-shallow-repository", check=False).strip()
        if shallow == "true":
            _git(repo, "fetch", "--deepen=50", check=False)
        base = _git(repo, "rev-parse", f"{head}^", check=False).strip()
    if _zero_sha(base):
        print(
            "release-notes: production deploy cancelled "
            "(cannot determine the previous commit to check for release notes)",
            file=sys.stderr,
        )
        return 0

    try:
        added = check_git_range(repo, base, head)
    except GuardError as e:
        print(f"release-notes: {e}", file=sys.stderr)
        print(f"release-notes: production deploy cancelled (no valid release notes in {base[:12]}..{head[:12]})")
        return 0

    paths = ", ".join(sorted({p for p, _ in added}))
    print(f"release-notes: ok: production range adds notes in {paths}; building")
    return 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="mode", required=True)

    t = sub.add_parser("text", help="validate a What to Test / What's New file")
    t.add_argument("--file", required=False, default=None)
    t.add_argument("--no-apple-limit", action="store_true")

    i = sub.add_parser("installer", help="validate notes for a Mac or other installer")
    i.add_argument("--file", required=False, default=None)

    g = sub.add_parser("git-range", help="require a notes-file addition between two commits")
    g.add_argument("--repo", default=".")
    g.add_argument("--base", required=True)
    g.add_argument("--head", required=True)
    g.add_argument(
        "--only-if-publishing",
        action="store_true",
        help="if the repo is not a publishing repo, exit 0 without checking",
    )

    s = sub.add_parser("git-push", help="pre-push hook (reads hook stdin)")
    s.add_argument("--repo", default="")

    v = sub.add_parser(
        "vercel-ignore",
        help="Vercel ignoreCommand: exit 0 to skip a production deploy without notes, exit 1 to build",
    )
    v.add_argument("--repo", default=".")

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.mode == "text":
            return mode_text(args)
        if args.mode == "installer":
            return mode_installer(args)
        if args.mode == "git-range":
            return mode_git_range(args)
        if args.mode == "git-push":
            return mode_git_push(args)
        if args.mode == "vercel-ignore":
            return mode_vercel_ignore(args)
        return _fail(f"unknown mode {args.mode}")
    except GuardError as e:
        return _fail(str(e))


if __name__ == "__main__":
    sys.exit(main())
