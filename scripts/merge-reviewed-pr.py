#!/usr/bin/env python3
"""Check review and CI evidence before a maintainer merges one pull request."""

import argparse
import json
import re
import subprocess
from datetime import datetime
from urllib.parse import urlencode

COPILOT_USER_ID = 175728472
CODEX_USER_ID = 199175422
CODEX_MARKER = "<!-- codex-review-state:v1 "
CORE_CHECKS = {"validate", "cli", "postgres"}
REVIEW_QUERY = """
query($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid baseRefName state isDraft reviewDecision mergeStateStatus
      reviewThreads(first:100, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved }
      }
    }
  }
}
"""


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def gh_json(*args):
    result = subprocess.run(["gh", *args], stdout=subprocess.PIPE, text=True)
    require(result.returncode == 0, "GitHub did not return successful verification evidence.")
    return json.loads(result.stdout)


def github_api(*args):
    return gh_json("api", "--hostname", "github.com", *args)


def api(repo, endpoint, **params):
    query = "?" + urlencode(params) if params else ""
    return github_api(f"repos/{repo}/{endpoint}{query}")


def api_pages(repo, endpoint, **params):
    query = urlencode({"per_page": 100, **params})
    return github_api("--paginate", "--slurp", f"repos/{repo}/{endpoint}?{query}")


def check_codex(repo, number, head):
    receipts = [
        comment for page in api_pages(repo, f"issues/{number}/comments") for comment in page
        if (comment.get("user") or {}).get("id") == CODEX_USER_ID
        and CODEX_MARKER in (comment.get("body") or "")
    ]
    require(receipts, "Codex has no review receipt for this pull request.")
    latest = max(receipts, key=lambda comment: (comment["updated_at"], comment["id"]))
    markers = [line for line in latest["body"].splitlines() if line.startswith(CODEX_MARKER)]
    require(len(markers) == 1 and markers[0].endswith(" -->"),
            "The latest Codex review receipt is malformed.")
    try:
        receipt = json.loads(markers[0][len(CODEX_MARKER):-len(" -->")])
    except ValueError:
        raise SystemExit("The latest Codex review receipt is malformed.") from None
    review = receipt.get("code_review") if isinstance(receipt, dict) else None
    require(isinstance(review, dict) and review.get("commit_sha") == head
            and review.get("status") == "completed"
            and review.get("has_any_findings") is False
            and review.get("has_unresolved_findings") is False,
            "Codex has not completed a no-findings review for the current head.")


def check_reviews(repo, number, head):
    reviews = [review for page in api_pages(repo, f"pulls/{number}/reviews") for review in page]
    copilot = [
        review for review in reviews
        if review.get("commit_id") == head and (review.get("user") or {}).get("id") == COPILOT_USER_ID
    ]
    require(copilot and all(review.get("submitted_at") for review in copilot),
            "Copilot has no completed review for the current head, or a review is still pending.")
    latest = max(copilot, key=lambda review: (datetime.fromisoformat(review["submitted_at"].replace("Z", "+00:00")), review["id"]))
    require(latest["state"] == "APPROVED", "Copilot has not approved the current head.")

    owner, name = repo.split("/")
    fields = ["-f", "query=" + REVIEW_QUERY, "-f", "owner=" + owner,
              "-f", "repo=" + name, "-F", f"number={number}"]
    while True:
        response = github_api("graphql", *fields)
        require(not response.get("errors"), "Could not verify review threads.")
        pr = response["data"]["repository"]["pullRequest"]
        require(pr and pr["headRefOid"] == head and pr["baseRefName"] == "main"
                and pr["state"] == "OPEN" and not pr["isDraft"],
                "The pull request head, target or state changed.")
        require(pr["reviewDecision"] == "APPROVED", "The pull request does not have approval.")
        require(pr["mergeStateStatus"] == "CLEAN", "GitHub does not report a clean merge state.")
        threads = pr["reviewThreads"]
        require(all(thread["isResolved"] for thread in threads["nodes"]),
                "The pull request has unresolved review discussions.")
        if not threads["pageInfo"]["hasNextPage"]:
            return
        cursor = threads["pageInfo"]["endCursor"]
        require(cursor, "Could not paginate review threads.")
        fields = fields[:8] + ["-f", "after=" + cursor]


def check_ci(repo, number):
    required = {
        check["context"]
        for page in api_pages(repo, "rules/branches/main")
        for rule in page if rule["type"] == "required_status_checks"
        for check in rule["parameters"]["required_status_checks"]
    }
    require(CORE_CHECKS <= required, "The main ruleset does not require all three core CI checks.")
    checks = gh_json("pr", "checks", str(number), "--repo", f"github.com/{repo}",
                     "--required", "--json", "name,state")
    missing = sorted(required - {check["name"] for check in checks})
    require(not missing, "Required checks have not reported: " + ", ".join(missing))
    unsuccessful = sorted({check["name"] for check in checks if check["state"] != "SUCCESS"})
    require(not unsuccessful, "Required checks need success: " + ", ".join(unsuccessful))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("number", type=int, help="Pull request number")
    parser.add_argument("--repo", default="linghaoSu/dev-agent", help="GitHub owner/repository")
    parser.add_argument("--merge", action="store_true", help="Squash-merge after checking; default is read-only")
    args = parser.parse_args()
    require(args.number > 0 and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", args.repo),
            "Provide a valid GitHub repository and positive PR number.")
    pr = api(args.repo, f"pulls/{args.number}")
    require(pr["state"] == "open" and not pr["draft"] and pr["base"]["ref"] == "main",
            "Only open, non-draft pull requests targeting main are supported.")
    head = pr["head"]["sha"]
    require(re.fullmatch(r"[0-9a-f]{40}", head), "The pull request does not have an exact head SHA.")
    check_ci(args.repo, args.number)
    check_codex(args.repo, args.number, head)
    check_reviews(args.repo, args.number, head)
    print(f"PR #{args.number} at {head} has clean Codex review, Copilot approval and successful required checks.", flush=True)
    if args.merge:
        subprocess.run(["gh", "pr", "merge", str(args.number), "--repo", f"github.com/{args.repo}",
                        "--squash", "--match-head-commit", head], check=True)


if __name__ == "__main__":
    main()
