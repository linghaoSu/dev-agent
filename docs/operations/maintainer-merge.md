# Merge a reviewed pull request

Use a trusted checkout of the Dev Agent main branch and authenticate the GitHub
CLI as a maintainer. Run the tool with Python 3:

```sh
python3 scripts/merge-reviewed-pr.py 123
python3 scripts/merge-reviewed-pr.py 123 --merge
```

The first command is read-only. The second checks again, then requests a squash
merge with GitHub's expected head SHA. For that exact commit, the tool
requires a completed Codex code review with no findings and a formal Copilot
approval. It also requires no unresolved review discussions and successful
checks from GitHub's native `gh pr checks --required` command. The tool
compares the results with the required contexts in the active rulesets for
main so an unreported context blocks readiness. GitHub must also report a
`CLEAN` merge state. This preflight also stops on `UNSTABLE`, including when
an optional check causes it.

This is a maintainer tool. Repository rules still enforce their configured
protections for every merge path. Other callers do not inherit the tool's
checks. GitHub's expected-head check rejects a changed PR head. A review
dismissal or rerun without a head change still relies on GitHub's configured
rules at merge time. Use the tool from trusted main, never from the PR being
evaluated.
