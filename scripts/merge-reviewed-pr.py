#!/usr/bin/env python3
"""Check review and CI evidence before a maintainer merges one pull request."""

import argparse
import json
import re
import subprocess
from urllib.parse import urlencode

CORE_CHECKS = {"validate", "cli", "postgres"}
REVIEW_QUERY = """
query($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid baseRefName state isDraft mergeStateStatus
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


def check_merge_state(repo, number, head):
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
                     "--json", "name,state,workflow")
    missing = sorted(required - {check["name"] for check in checks})
    require(not missing, "Required checks have not reported: " + ", ".join(missing))
    # PRs opened before docs classification moved into CI retain the previous workflow name.
    require(any(check["name"] == "docs-build" and check["workflow"] in {"CI and release images", "Documentation"}
                for check in checks),
            "Documentation has not reported its build decision.")
    unsuccessful = sorted({check["name"] for check in checks
                           if check["name"] in required and check["state"] != "SUCCESS"})
    require(not unsuccessful, "Required checks need success: " + ", ".join(unsuccessful))
    incomplete = sorted({f'{check["workflow"]}/{check["name"]}: {check["state"]}'
                         for check in checks if check["state"] not in {"SUCCESS", "SKIPPED"}})
    require(not incomplete, "Checks need success or an explicit skip: " + ", ".join(incomplete))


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
    check_merge_state(args.repo, args.number, head)
    print(f"PR #{args.number} at {head} has resolved review discussions and successful required checks.", flush=True)
    if args.merge:
        merge = ["gh", "pr", "merge", str(args.number), "--repo", f"github.com/{args.repo}",
                 "--squash", "--match-head-commit", head]
        dependents = api(args.repo, "pulls", state="open", base=pr["head"]["ref"], per_page=1)
        if dependents:
            print("Source branch is still the base of an open pull request. Delete it after moving the dependent PR.", flush=True)
        else:
            merge.append("--delete-branch")
        subprocess.run(merge, check=True)


if __name__ == "__main__":
    main()
