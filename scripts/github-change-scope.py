#!/usr/bin/env python3
"""Classify the complete change to the tree that GitHub Actions checks out."""

import json
import os
import re
import subprocess
import sys


DOCS_ONLY_FILES = {
    b"README.md",
    b"README.zh-CN.md",
    b"scripts/verify-published-docs.py",
}
NON_PRODUCT_FILES = DOCS_ONLY_FILES | {b"AGENTS.md"}
SITE_INPUTS = DOCS_ONLY_FILES | {
    b"package.json",
    b"pnpm-lock.yaml",
    b"pnpm-workspace.yaml",
    b".github/actions/docs-build/action.yml",
    b".github/workflows/ci-and-release.yml",
    b".github/workflows/docs-pages.yml",
    b".github/workflows/change-scope.yml",
    b"scripts/github-change-scope.py",
}


def git(*args):
    return subprocess.check_output(
        ["git", *args], stderr=subprocess.DEVNULL, timeout=30,
    )


def changed_paths(event_name, event, head):
    if not re.fullmatch(r"[a-f0-9]{40}", head):
        raise ValueError("invalid event commit")

    if event_name == "pull_request":
        base = event["pull_request"]["base"]["sha"]
        source = event["pull_request"]["head"]["sha"]
        # Compare GitHub's tested merge tree with its first parent. Confirm both
        # parents before relying on the tree to represent this pull request.
        parents = git("rev-list", "--parents", "-n", "1", head).decode("ascii").split()
        if parents != [head, base, source]:
            raise ValueError("unexpected pull request merge parents")
    elif event_name == "push":
        base = event["before"]
        if event["after"] != head or event.get("forced") or event.get("deleted"):
            raise ValueError("unexpected push range")
    else:
        raise ValueError("event requires full verification")

    if not re.fullmatch(r"[a-f0-9]{40}", base) or base == "0" * 40:
        raise ValueError("missing base")
    if git("rev-parse", "HEAD").strip() != head.encode("ascii"):
        raise ValueError("unexpected checkout")

    paths = tree_diff(base, head)
    if not paths:
        raise ValueError("empty diff")
    return paths


def tree_diff(base, head):
    raw = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, head, "--")
    if raw and not raw.endswith(b"\0"):
        raise ValueError("incomplete diff")
    return raw[:-1].split(b"\0") if raw else []


def site_inputs_changed(paths):
    return any(path.startswith(b"docs/") or path in SITE_INPUTS for path in paths)


def scope(event_name, event, head):
    try:
        paths = changed_paths(event_name, event, head)
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        return True, True

    product = any(not (path.startswith(b"docs/") or path in NON_PRODUCT_FILES) for path in paths)
    return product, site_inputs_changed(paths)


def publication_is_current(source):
    if not re.fullmatch(r"[a-f0-9]{40}", source):
        raise ValueError("invalid publication commit")
    return not site_inputs_changed(tree_diff(source, "HEAD"))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--publication-source":
        current = publication_is_current(sys.argv[2])
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(f"current={str(current).lower()}\n")
        sys.exit(0)
    try:
        with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as event_file:
            product, docs = scope(os.environ["GITHUB_EVENT_NAME"], json.load(event_file), os.environ["GITHUB_SHA"])
    except (KeyError, OSError, ValueError):
        product, docs = True, True

    lines = f"product={str(product).lower()}\ndocs={str(docs).lower()}\n"
    print(lines, end="")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(lines)
