# Merge a reviewed pull request

Use a trusted checkout of the Dev Agent main branch and authenticate the GitHub
CLI as a maintainer. Run the tool with Python 3:

```sh
python3 scripts/merge-reviewed-pr.py 123
python3 scripts/merge-reviewed-pr.py 123 --merge
```

The first command is read-only. The second checks again, then requests a squash
merge with GitHub's expected head SHA. Move any open PR targeting the source
branch before deleting it. Fix actionable review findings and verify the fix. When a suggested
guard duplicates an existing guarantee or covers a low-impact case outside
the supported workflow, explain the decision in the discussion and resolve
it. The tool requires resolved discussions and a `CLEAN` GitHub merge state.
A bot approval is optional.

The tool reads the checks reported for the current pull request with
`gh pr checks`. Every context required by the active rulesets for main must
appear and succeed. **CI and release images** must also report its
`docs-build` decision. The tool accepts the earlier **Documentation** check
for existing PRs. CI classifies the change once for product and documentation
checks. A PR builds and verifies the site with read-only permissions. Only a
push to `main` that affects the site invokes the publication workflow
automatically. Maintainers can also run **Documentation** manually.

Other checks may succeed or explicitly report
`SKIPPED`, as the Docs build does for changes outside the site inputs.
Pending, failed, or cancelled checks block the preflight.

This is a maintainer tool. Repository rules still enforce their configured
protections for every merge path. Other callers do not inherit the tool's
checks. GitHub's expected-head check rejects a changed PR head. A review
dismissal or rerun without a head change still relies on GitHub's configured
rules at merge time. Use the tool from trusted main, never from the PR being
evaluated.
