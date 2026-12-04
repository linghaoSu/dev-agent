#!/usr/bin/env python3
"""Check review and CI evidence before a maintainer merges one pull request."""

import argparse
import json
import re
import subprocess
from datetime import datetime
from urllib.parse import urlencode

ACTIONS_APP_ID = 15368
COPILOT_USER_ID = 175728472
CORE_CHECKS = {"validate", "cli", "postgres"}
WORKFLOW_PATH = ".github/workflows/ci-and-release.yml"
REVIEW_QUERY = """
query($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid baseRefName state isDraft reviewDecision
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
    result = subprocess.run(["gh", "api", "--hostname", "github.com", *args],
                            check=True, stdout=subprocess.PIPE, text=True)
    return json.loads(result.stdout)


def api(repo, endpoint, **params):
    query = "?" + urlencode(params) if params else ""
    return gh_json(f"repos/{repo}/{endpoint}{query}")


def api_pages(repo, endpoint, **params):
    query = urlencode({"per_page": 100, **params})
    return gh_json("--paginate", "--slurp", f"repos/{repo}/{endpoint}?{query}")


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
        response = gh_json("graphql", *fields)
        require(not response.get("errors"), "Could not verify review threads.")
        pr = response["data"]["repository"]["pullRequest"]
        require(pr and pr["headRefOid"] == head and pr["baseRefName"] == "main"
                and pr["state"] == "OPEN" and not pr["isDraft"],
                "The pull request head, target or state changed.")
        require(pr["reviewDecision"] == "APPROVED", "The pull request does not have approval.")
        threads = pr["reviewThreads"]
        require(all(thread["isResolved"] for thread in threads["nodes"]),
                "The pull request has unresolved review discussions.")
        if not threads["pageInfo"]["hasNextPage"]:
            return
        cursor = threads["pageInfo"]["endCursor"]
        require(cursor, "Could not paginate review threads.")
        fields = fields[:8] + ["-f", "after=" + cursor]


def linked_to_pr(run, pr):
    return any(candidate["number"] == pr["number"]
               and candidate["base"]["ref"] == pr["base"]["ref"]
               and candidate["head"]["sha"] == pr["head"]["sha"]
               for candidate in run["pull_requests"])


def check_ci(repo, pr):
    rules = [rule for page in api_pages(repo, "rules/branches/main") for rule in page]
    checks = {
        (item["context"], item.get("integration_id"))
        for rule in rules if rule["type"] == "required_status_checks"
        for item in rule["parameters"]["required_status_checks"]
    }
    require({(check, ACTIONS_APP_ID) for check in CORE_CHECKS} <= checks,
            "Main does not require all three core GitHub Actions checks.")
    require(all(app == ACTIONS_APP_ID for _, app in checks),
            "A required check uses another or unspecified integration. Verify it separately.")

    head = pr["head"]["sha"]
    workflow_file = WORKFLOW_PATH.rsplit("/", 1)[1]
    workflows = [
        run for page in api_pages(
            repo, f"actions/workflows/{workflow_file}/runs", event="pull_request", head_sha=head,
        )
        for run in page["workflow_runs"]
        if run["head_sha"] == head and run["head_branch"] == pr["head"]["ref"]
        and (run.get("head_repository") or {}).get("id") == pr["head"]["repo"]["id"]
    ]
    matching_workflows = [run for run in workflows if linked_to_pr(run, pr)]
    latest_workflow = max(matching_workflows, key=lambda run: run["id"], default=None)
    require(latest_workflow and latest_workflow["status"] == "completed"
            and latest_workflow["conclusion"] == "success",
            "The latest current-head pull-request workflow is missing, unsuccessful or pending.")
    require(not any(run["id"] > latest_workflow["id"] and not run["pull_requests"] for run in workflows),
            "GitHub has not yet linked a newer same-head workflow to a pull request.")
    run_id = str(latest_workflow["id"])

    runs = [run for page in api_pages(repo, f"commits/{head}/check-runs", filter="all")
            for run in page["check_runs"]]
    job_url = re.compile(
        rf"https://github\.com/{re.escape(repo)}/actions/runs/{run_id}/job/(\d+)", re.IGNORECASE)
    jobs = {}
    for context, app in sorted(checks):
        matching = [
            (run, job)
            for run in runs
            if run["name"] == context and run["head_sha"] == head and (run.get("app") or {}).get("id") == app
            if (job := job_url.fullmatch(run["details_url"] or ""))
        ]
        require(matching, f"Required check {context} has no job receipt in the matching workflow.")
        latest, job = max(matching, key=lambda entry: entry[0]["id"])
        require(latest["status"] == "completed" and latest["conclusion"] == "success",
                f"Required check {context} is not successful on the current head.")
        jobs[context] = job[1]

    run = api(repo, f"actions/runs/{run_id}")
    require(run["event"] == "pull_request" and run["path"] == WORKFLOW_PATH
            and run["head_sha"] == head and run["head_branch"] == pr["head"]["ref"]
            and run["head_repository"]["id"] == pr["head"]["repo"]["id"]
            and run["status"] == "completed" and run["conclusion"] == "success",
            "The required jobs do not belong to a successful current-head pull-request workflow.")
    require(linked_to_pr(run, pr), "GitHub no longer links the workflow run to this pull request head.")
    attempt = api_pages(repo, f"actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs")
    successful = {(job["name"], str(job["id"])) for page in attempt for job in page["jobs"]
                  if job["status"] == "completed" and job["conclusion"] == "success"}
    require(all((name, job_id) in successful for name, job_id in jobs.items()),
            "The latest workflow attempt does not contain all the successful required jobs.")
    return run_id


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
    run_id = check_ci(args.repo, pr)
    check_reviews(args.repo, args.number, head)
    print(f"PR #{args.number} at {head} has approved review and a successful Actions run {run_id}.", flush=True)
    if args.merge:
        subprocess.run(["gh", "pr", "merge", str(args.number), "--repo", f"github.com/{args.repo}",
                        "--squash", "--match-head-commit", head], check=True)


if __name__ == "__main__":
    main()
