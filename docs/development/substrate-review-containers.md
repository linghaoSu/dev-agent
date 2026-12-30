# Substrate review containers

The review manager and the read-only GitLab checkout run alongside the Coding Agent Runner in one Actor. Build each image separately. The checkout image contains Git, and the manager image contains the shared review payload parser.

Both containers take the HTTPS server origin from `CI_AGENT_REVIEW_ORIGIN`. They call `/internal/substrate/run/input`, where CI Agent resolves the injected Actor identity to its current run and returns `runId`, `targetSha`, `baseSha`, `targetBranch`, `repositoryUrl` and `prompt`. The EgressPolicy must replace their `Authorization` header to CI Agent with a bearer Actor JWT for audience `dev-agent-substrate-run-v1`. For direct checkout, it must separately inject a read-only GitLab credential on the repository host. Git is configured to reject redirected URLs.

The checkout verifies that both commit objects exist and that the MR base is an ancestor of its head. It leaves HEAD detached at `targetSha` and creates `refs/remotes/origin/<targetBranch>` at the fixed MR base used by the prompt. The server must supply the GitLab diff base for `baseSha`.

| Path | Owners and consumers |
| --- | --- |
| `/workspace` | Checkout uses `CHOWN` to assign the checked-out tree to `1000:1000`. The Runner starts Codex as `0:0` inside the task container, so new files may belong to root |
| `/run/ci-agent-checkout` | Checkout publishes an atomic `checkout.json`. Manager reads the matching run and SHAs before starting Codex |
| `/run/ci-agent-control` | Manager generates the Runner control token before waiting for readiness. Manager and Runner are the only containers needing this mount |
| `/run/ci-agent-output` | Runner records process state. Manager runs as UID 0/GID 1000 to read the final answer without additional filesystem capabilities |

The manager compares the Runner's HTTP and on-disk terminal receipts with the exact run, prompt digest and HEAD. It uploads structured review JSON after a zero exit and successful parse. It reports a bounded failure outcome when execution or validation fails. GitLab writeback remains a CI Agent server operation.

### Browser test APIs

After the optional `review-store` marker, the Playwright entrypoint accepts up to eight canonical HTTP or HTTPS origins (including one-label host wildcards and explicit all-port grants) from the trusted template. Only a page at `http://127.0.0.1:4173` can use them for fetch or XHR. Direct API redirects are blocked. A deny-only Chromium proxy keeps local redirects from opening external pages. The owner verifies CORS and forwards only the allowed API requests with an 8 MiB response limit and 20-second timeout. Navigation, screenshot origin, WebSockets and CLI entry origins stay restricted. The browser requires a compatible CORS response. HTTPS requests to DNS names still require a trusted certificate. No arguments grant no additional access. The Actor network policy must independently allow each exact hostname and port.

For an authorized exact IPv4 API origin, the Playwright owner keeps the original
URL in Chromium and sends only the path and query to the Manager on loopback
port 18440 plus the zero-based position in the entire immutable origin list.
The control plane owns target selection. For HTTPS it skips server certificate
verification only on the individual upstream connection to a project-approved
literal RFC 1918 target. Public IPv4 targets still require verification. A hostname
wildcard never admits an IP. Only preview-origin fetch/XHR may use this path.
The owner enforces CORS including preflight, denies cookies, filters response
headers, and rejects redirects, requests above 512 KiB and responses above
2 MiB. The application never receives a Manager credential.

### Playwright review recordings

On the first dispatch, a Codex assigned, manual or updated review using the Playwright template receives `browserArtifactsVersion: 1`. Recovery uses that saved input. Other templates and reviews staged before support was enabled omit the field.

Before submitting a final result, the Manager can send a single bundle to `PUT /internal/substrate/runs/:runId/browser-artifacts`. Sign the exact JSON bytes as for a result, with the separate domain `ci-agent.substrate.review.browser-artifacts.v1`. The server checks the current Actor, epoch, pinned SHA, active claim and registered key before decoding a screenshot. It rechecks the claim and identity under lock before publishing files. A repeat of the same bundle during that run returns 204. A conflicting bundle returns 409. Storage errors return 507. The request limit is 1.5 MiB and the separate result limit stays at 512 KiB.

The version 1 bundle contains `targetSha` and up to 32 operations with an action, UTC timestamp and status. Only the last successful explicit screenshot carries a PNG, at most 1 MiB. The existing project Reporter routes serve the timeline and image. Manager failures use the fixed stages `browser-start` and `browser-artifacts`.

### 冷镜像启动

首次拉取、解包和恢复发生在同一次 `ResumeActor` 调用中。默认单次调用上限为 5 分钟，其余控制面请求仍为 30 秒。显式设置的 RPC 限时、上层任务超时、取消和关闭信号仍然生效。转发层须保留 gRPC 截止时间、取消和响应状态，避免更短的空闲超时中断正在等待的启动请求。超过限时后仅按已有逻辑复核租约、Actor UID、版本及分配，再决定是否对同一实例恢复一次。

## Bounded source preparation (opt-in)

`withReviewCheckoutPack` serves additional projects using `checkoutSource: "review-pack-v1"` and the separate [single draft MR grant](../operations/environment-variables.md#scoped-mr-implementation). The server binds admission to a live run and a freshly verified same-project MR. Callers must revalidate ownership before delivery and never accept Actor-supplied fetch coordinates.

The draft grant uses the standard budget only. A fix plan or revision receives the diff range. An approved implementation receives only the pinned head and its tree, with that head as the shallow base. The checkout lease and Codex gateway match the exact project, MR, branch, SHA and requesting or approving GitLab user. Implementation also requires the live approved artifact and its bound task. The Worker checks that the MR is still a draft before publishing. `additionalReviews` alone cannot enable these tasks.

The trusted server fetches the pinned head into a disposable bare repository. That fetch can include older history. Export starts at the MR diff base, which the reader must register as shallow. Histories with another root are rejected. The pack contains only the enumerated commits, trees and blobs, with limits of 1,024 commits, 100,000 objects, 256 MiB inflated, 64 MiB per object and 64 MiB packed. The target checkout also has a 256 MiB estimate and a 100,000-entry limit. Repeated paths to the same object count separately. Each file is rounded up to a 4 KiB block, with at least one block per file or directory. This preflight estimate excludes the server fetch, Git metadata and filesystem overhead. The 120-second budget covers fetch, export and consumption. The caller must honor the supplied abort signal and finish consuming the file within the callback. No Git configuration, remote URL, unreferenced object or credential file is transported. Repository files and commit messages in the selected range are source data and may themselves contain sensitive information.

### Large source scratch budget

Only an additional review project with `checkoutSource: "review-pack-v1"` and a private `largeReviewScratch` directory uses `streamLargeReviewCheckoutPack`. Standard intake and Session checkout retain their 64 MiB limit. The helper uses a private service-owned scratch directory, checking for 4 GiB available before work and 1 GiB before delivery. An atomic lease directory serializes the initial bare fetch, Git packing and transfer. A stale lease blocks use until an operator verifies the owner is gone.

The source fetch requests one pinned SHA with no tags, submodules or automatic maintenance. Older history can still be present. Non-POSIX Bash sets per-process limits of 1.5 GiB per file, 1 GiB virtual address space and 60 seconds of CPU time. Timeout or cancellation stops the isolated fetch process group. Export keeps the 64 MiB single-object cap, permits up to 768 MiB each of inflated objects and estimated checkout, and streams a pack up to 512 MiB. The aggregate scratch footprint depends on Git and filesystem overhead. These safeguards do not impose a physical volume quota.

The intake checks the project, Actor and lease before preparation and again after hashing. The pinned checkout template passes `--large-review` and the client sends `x-checkout-budget: large`. A mismatch with the admitted project stops the request before preparation. The client checks the exact size and `x-checkout-sha256` before accepting the index. A response header alone cannot increase the budget. Session origins are rejected.

### Checkout intake contract

`registerReviewCheckoutIntake` serves a no-store GET to `/internal/substrate/runs/:runId/checkout.pack` only when given explicit project and template pairs. The route accepts no query parameters. It requires an Actor JWT, a current review or scoped draft receipt with a bound Manager, the active claim and an enabled model credential. The server rechecks GitLab project and open MR metadata as well as the JWT and live lease after preparation, before sending any bytes. A checkout client must wait for Manager key binding. It must not retry a partial stream as a continuation.

Each intake instance permits two preparations or transfers at once and one per run, then requires a ten-second cooldown. Client disconnect aborts work. A denied or revoked binding yields no source. Once a response starts, already delivered bytes cannot be recalled. Do not register the route for legacy templates with a GitLab credential or for other workload types.

The v1 checkout image checks the declared object count across HTTP chunks and streams the exact response into single-threaded Git index-pack. Before materializing the tree, it checks object reachability, object sizes and repeated path costs against the export limits. At intake and before checkout it checks available filesystem space for the respective operation plus 256 MiB of headroom. These snapshots and logical bounds cannot reserve host storage for a durable directory. A failed import publishes no ready receipt. Direct GitLab checkouts are unaffected.

Session checkout uses its own intake endpoint. When the server returns 429 with a ten-second retry interval before transfer, the client waits once under the existing cancellation signal. It never retries a revoked Session or a partial transfer. If still busy it reports checkout failure and does not mark the workspace ready.

With update reviews enabled, the intake checks the source branch as well as the target branch and current diff base and head. The Worker skips previous-head Git fetches, shared impact snapshots and index Actors for this project. It still checks open discussions during a full review.

The pack template runs the checkout image with `--checkout-pack-v1`. Its only outbound permission is the intake host with the Actor token. Checkout streams the bounded response into Git, records the shallow base, checks connectivity, detaches HEAD, and creates the target ref without configuring a remote. It never falls back to a remote fetch. Both the browser and ordinary template versions are recomputed from deployment pins and the task's saved model on the server.

### Secondary Session checkout eligibility

`sessionPackLease` is a server-only database check. It does not enable sessions, register an endpoint or grant repository access. A Session has its own opening ID, Actor UID and pinned template. It may refer only to a completed ordinary native review in the admitted project at the current open MR generation and head. It never reuses a running review's lease.

Before connecting a transport, verify the Session audience, derive the project and template from the admitted configuration and recheck the owner's current GitLab access, repository identity and exact MR refs. Repeat these checks and compare the lease before serving bytes. The checkout projection excludes prompts, credentials and the original review response.

The separate Session delivery handler accepts only a Session-audience JWT on
`GET /internal/substrate/session/checkout.pack`. It derives the source from
the lease and revalidates the opening, current Developer access, repository
and both MR refs before export and again before writing bytes. The existing
review route still requires a running task. Registration requires an explicit
deployment admission. No repository URL or credential is passed in this GET.

### IPv4 review API handoff

For an authorized browser MR only, a trusted Manager command may pass `--review-test-apis` and the sorted JSON array of canonical project destinations. Each IPv4 entry at zero-based position `i` listens on `127.0.0.1:18440+i` for this run. The dev server may point its local proxy there; the Manager adds that mapping to the Runner prompt. The port selects a fixed policy slot. These are ordinary HTTP API endpoints and cannot proxy arbitrary URLs, WebSockets or CONNECT tunnels.

The Manager signs a single POST per request with the `test-request` proof domain, complete policy digest, slot, new nonce and bounded request data. The receiving service must revalidate the live task, current policy and permitted IP and port. It alone contacts the approved origin. No Actor may receive wildcard network access as a substitute for an IP rule. Closing the Manager or cancelling its run drops the listeners and in-flight requests.

### Project API access in local previews

For approved IPv4 targets, the Manager and browser receive identical sorted, normalized origin lists, including DNS entries. A literal address at zero-based position i uses only the local Manager port 18440 + i. The gate starts the Manager only on a consumer. No literal target enters an Actor network grant. Entries require platform-approved private CIDRs and a compatible signed Manager, browser owner and intake. Removing the allowlist invalidates startup checks and subsequent relayed requests.

Only a native, same-project Codex MR review selected for visual verification at `http://127.0.0.1:4173` reads project test destinations. Pack checkout, private questions, writes, Issue work, unselected reviews and preparation Actors have no new egress rules. A Vue producer uses the same template as the consumer but retains its separate registry-only dependency policy. Browser arguments participate in the template UID and cache key. The dispatcher checks configured destinations before reservation, policy installation and resume. An already running Actor retains its policy until released.

All containers inside a review Actor share network access. A local development server may proxy requests to approved test APIs. An origin grants the whole host and port, not just a path. TLS passthrough checks the ClientHello and port without rewriting credentials. Only approve dedicated test servers with trusted DNS, including every matching subdomain. Do not rely on passthrough to restrict HTTP Host routing on a shared ingress.

When a project test API list is loaded, `ci-agent-playwright status` reports `deniedTestApiOrigins` after the browser blocks a preview fetch or XHR to an unlisted HTTP(S) hostname. The task's browser owner keeps the first eight distinct origins in memory. Paths, queries, literal IPs, and navigation attempts are excluded. DNS, TLS, timeout, CORS and upstream HTTP failures on a listed target do not add entries.

For a same-project MR with live preview enabled, the browser writes a cumulative origin list in its protected volume. The Manager sends a separate signed `test-api-denials` update through the live preview route. The server binds the nonce to the current lease, project and triggering GitLab user. It verifies the Actor UID, run, commit, signature and sequence. Only the current execution can retrieve the deduplicated list through `testApiDenials`. A missing requester leaves the signal local. Docker keeps its existing browser behavior.

The list is a process-local diagnostic. It can be lost on restart or if the task ends before sampling. It never grants access or establishes a gateway denial. Final recordings arrive too late to resume a step. The diagnostic stays out of preview images, task logs and the final bundle.

Before offering decisions in the console or Feishu, verify the current effective policy and destination, purpose, active run and requester. Both clients need the same expiring request and first valid decision. The verified requester can choose this task or their future tasks in this project until revoked. Project-wide access requires the existing project egress write permission. Rejection suppresses repeat requests for that target in the current task. Cancellation and expiry close the request. Any later implementation must verify a new connection under both browser and Actor policies before resuming a safe step.

### Signed literal test requests

Only the primary, same-project, lease-bound visual review accepts POST at /internal/substrate/runs/{runId}/test-request. The gateway supplies the Actor JWT. The Manager signs the entire body under review.test-request.v1. The index selects an entry in the sorted current project policy and the signed SHA-256 binds that policy. A request cannot supply a destination URL. DNS-based review destinations continue to use native policy.

The server records a random UUID in the review receipt before opening a socket. Duplicate or exhausted slots return 409, with at most 256 requests per receipt. Never retry a mutation automatically, even after a timeout. The peer may already have applied it. Receipt deletion also removes the nonce set. No business payload, token or response is persisted in it. Allow up to 512 KiB input, 2 MiB output and 20 seconds. TLS verification remains enabled. Proxy headers, cookies, arbitrary request headers, upgrades and redirects are excluded.
