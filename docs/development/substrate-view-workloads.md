# Substrate review-view workloads

The `MR_REVIEW_VIEW_HOVER` lane carries three kinds of payload: prewarm, hover extraction, and on-demand comparison diff. The `MR_REVIEW_VIEW_COMPARE` agent task produces an explanation. These workloads have different inputs and results.

## On-demand comparison diff

The `view-diff` image uses the same deterministic `computeComparisonDiff` routine as the local lane. It fetches the exact saved head and verifies every saved base, start and range endpoint as a commit. Range endpoints must belong to the view's comparable revisions. It works on Git objects without checking out or executing repository content. A single UID 1000 container uses a pinned image and no added capabilities.

The private input route `/internal/substrate/view-diff/input` returns the fixed repository URL, view's complete diff, range endpoints, and configured options. The Actor sends `{status, headSha, fromSha, toSha, diff, map}` to `/internal/substrate/view-diff/<runId>/result` for a completed comparison. Failed computations send the same SHA binding and status. Input and result each have a 16 MiB cap. The template injects an Actor JWT with audience `dev-agent-substrate-view-diff-v1` only on the CI Agent host, and an independent project-scoped GitLab `read_repository` credential only on the repository host.

The workload does not activate task routing. Server admission must bind the view ID, generation, current task claim, repository project and all pinned SHAs before returning the input or accepting a receipt. The server saves the `DiffSnapshot` and `ReviewViewDiffLineMap` through the existing view API. A server must keep a historical comparison on its existing execution path if its scoped GitLab credential cannot fetch a required saved commit.

## Bundled TypeScript hover

The optional `viewHover` section of the Substrate runtime file reuses the `viewDiff` project, worker selector, resource, digest-pinned image and GitLab read-credential fields. It uses `viewHoverOrigin` for the server's exact HTTPS origin. Set it only after the deployment routes the native hover endpoints and verifies the workload on that worker pool.

The normal hover lane can route published TypeScript-only snapshots for the configured project to this dedicated one-container Actor. The Actor extracts both saved commits with the same bundled TypeScript extractor, transfers the existing typed result, and leaves final hover index persistence to the server. The server binds receipt access to the actual view generator, unchanged diff, current merge request and live task claim. Actor authentication uses the `dev-agent-substrate-view-hover-v1` audience. GitLab receives only the independent scoped read credential through egress. The Go and Vue templates also pass the mounted trust bundle as `SSL_CERT_FILE` so the snapshot helper can supply it to Git when rebuilding the child environment.

The initial scope covers published TypeScript-only views whose extraction does not require installing workspace packages. The Actor reports dependency-required results explicitly. Native code-index backfill, local unpublished handoffs, Vue and Go still need their respective workload paths before this option is used for broad rollout.

## Other modes

Prewarm installs selected dependencies from the saved MR snapshot and populates the existing code-index cache. Hover extraction with workspace dependencies consumes the diff, pinned source snapshots and dependency index. These paths still require an Actor-side dependency and cache contract, including Go downloads and Vue extraction. Comparison explanations still require a coding agent and the review-view explanation producer's result contract.

## Private review directions (internal callback only)

The private Substrate question store supports an internal `steer-v1` binding for one running question. Only a private OAuth Actor advertising `x-ci-agent-private-control: steer-v1` at input can negotiate it. The server confirms with `control: "steer-v1"` only if the direction store and model receiver are present. Legacy Actors, API keys and public answers keep the original protocol. The owner list includes `canSteer: true` only while the current binding can accept a further direction. The write rechecks admission under lock. Browser guidance still cancels and follows up. A future caller must reauthorize the viewer against GitLab, derive the owner and credential from the authenticated session, and authenticate the signed Actor request before delivery or confirmation. The initial model grant remains single-use.

Directions remain on the private question until cancellation or finalization. A transaction rechecks the original view, credential, lifecycle, lease, run, Actor UID and input binding under lock. Only one text instruction can be outstanding. Up to four distinct request IDs are accepted, each with at most 4,000 UTF-16 units. The Actor receives the next sequence at most once and binds it to its own native thread and turn. On an ambiguous RPC, fail the question without redelivery. Completion must attest to the last confirmed sequence and cannot overtake an outstanding instruction.

The internal Actor posts to `/internal/substrate/private-question/:runId/direction` with its private JWT and Ed25519 proof under `private-question.direction`. The signed JSON contains `inputSha256`, `sequence` (1–4) and `op`. A `poll` returns 204 or a random UUID ticket. Both `take` and `confirm` sign that ticket as well, and recheck the owner's current evidence and credential. A rejected or ambiguous delivery must never be retried on a different turn. A signed completed result with directions includes `applied` equal to the last confirmed sequence. The current UI continues to use cancellation followed by a new question.

After a confirmed native steer, the Actor signs `op: "model"` with the same sequence, input digest and ticket. Only that exact grant can be consumed once. Until consumption the server rejects a completed answer and further steering. A failed upstream call retires the grant. The server rebuilds the pinned evidence and image list and appends ordered viewer instructions from the private row as user messages. It does not accept an Actor transcript, model choice, tools or upstream continuation ID. A terminal bridge cannot use direction grants.

The viewer API accepts `POST /api/review-views/:viewId/questions/:questionId/steer` with a UUID `requestId`, plain `text` and the same `baseSha`, `headSha`, `startSha`, `viewTaskId` as the existing question. Current OAuth, Reporter access, live MR, native producer, model and owner credential must still match. The server resolves the running Actor from the private question. A 202 only confirms queuing. A 409 requires refreshing the question and never cancels it automatically. A viewer cannot specify a thread, turn, Actor, endpoint or model.

## Browser review store downloads

Only the dedicated root preparer runs pnpm with eight concurrent network requests and one retry per eligible fetch. The pinned pnpm clears its request timer on response headers. For a successful GET of a .tgz archive, the preparer interrupts that response after 30 seconds without body data. Even a slow response keeps its timer refreshed while bytes arrive. pnpm handles retry and integrity verification with the same store. A cancelled install or expired overall budget stops the process group. Snapshot checkout, installation and retry share the original preparation deadline. Ordinary Vue hover and offline installs remain separate.
