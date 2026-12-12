# Substrate review-view workloads

The `MR_REVIEW_VIEW_HOVER` lane carries three kinds of payload: prewarm, hover extraction, and on-demand comparison diff. The `MR_REVIEW_VIEW_COMPARE` agent task produces an explanation. These workloads have different inputs and results.

## On-demand comparison diff

The `view-diff` image uses the same deterministic `computeComparisonDiff` routine as the local lane. It fetches the exact saved head and verifies every saved base, start and range endpoint as a commit. Range endpoints must belong to the view's comparable revisions. It works on Git objects without checking out or executing repository content. A single UID 1000 container uses a pinned image and no added capabilities.

The private input route `/internal/substrate/view-diff/input` returns the fixed repository URL, view's complete diff, range endpoints, and configured options. The Actor sends `{status, headSha, fromSha, toSha, diff, map}` to `/internal/substrate/view-diff/<runId>/result` for a completed comparison. Failed computations send the same SHA binding and status. Input and result each have a 16 MiB cap. The template injects an Actor JWT with audience `dev-agent-substrate-view-diff-v1` only on the CI Agent host, and an independent project-scoped GitLab `read_repository` credential only on the repository host.

The workload does not activate task routing. Server admission must bind the view ID, generation, current task claim, repository project and all pinned SHAs before returning the input or accepting a receipt. The server saves the `DiffSnapshot` and `ReviewViewDiffLineMap` through the existing view API. A server must keep a historical comparison on its existing execution path if its scoped GitLab credential cannot fetch a required saved commit.

## Other modes

Prewarm installs selected dependencies from the saved MR snapshot and populates the existing code-index cache. Hover extraction consumes the diff, pinned source snapshots and dependency index, and returns the existing typed hover rows. Those modes still require an Actor-side dependency/cache contract, including Go downloads and TypeScript extraction. Comparison explanations still require a coding agent and the review-view explanation producer's result contract.
