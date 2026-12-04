# Controlled rollout preflight

This fixture prepares the control plane for an isolated GitHub-hosted rollout exercise. It attaches only to the disposable Kind lifecycle cluster and uses independent Redis and PostgreSQL storage. AX Control and the base AX runner must be supplied as immutable public or job-local image references. The base runner is extended only with a one-use fixture CA. The launcher verifies the unchanged native Codex executable against its real build-time pin in both images.

The worker's existing AX HTTP proxy setting points at a fixture that accepts only CONNECT for the Codex API hostname. It forwards these requests to its own loopback TLS server. The leaf key lives in an ephemeral Kind Secret. Only the CA certificate enters the derived image, which stays in Kind's local registry. The proxy leaves no path to the public API and accepts only a synthetic API key.

The hosted job reuses the existing lifecycle steps for Kind, the Guest Router loopback forward, PostgreSQL migration and the pnpm workspace. Pass the loopback address as `AX_GUEST_ADDRESS` and provide immutable `AX_ROLLOUT_CONTROL_IMAGE`, `AX_ROLLOUT_NATIVE_BASE` and `AX_ROLLOUT_REDIS_IMAGE`, then invoke:

```sh
bash fixtures/ax-controlled-rollout/with-control-plane.sh pnpm exec tsx fixtures/ax-controlled-rollout/preflight.mts
```

The wrapper uses the same probe as the standalone GitHub native transport job. It first verifies CONNECT with the image's CA bundle, then checks the pinned binary's version and one app-server initialization, thread and completed turn. Both run in a networkless container against the local HTTPS fixture with a synthetic key. If native app-server makes no CONNECT attempt, the probe also tries an explicit local provider as a diagnostic. A passing local control does not satisfy the native proxy check. The cluster proxy also connects only to its own loopback origin. The Worker exercise permits the disposable proxy Service address as one IPv4 /32. This lets the gateway carry CONNECT to the original Service address while the proxy confines the tunnel to its loopback origin. The standalone startup preflight performs no native turn.

The application preflight exercises the production configuration and startup assembly. It requires successful reads from both AX Control and authenticated, read-only Substrate. It validates the fixture server without sending a Codex request. The separate Worker exercise must start with a newly enqueued task and assert its saved AX route, real Actor/template/image provenance and the result of one controlled turn. It must also check that the unlisted task never acquires a controlled record. The application preflight alone makes no claim about Worker routing or task execution. The separate native wire probe uses a synthetic API key and makes no claim about OAuth.

## Worker turn

Set `FIXTURE_CONTROLLED_WORKER_TURN=1` on the wrapper to add a job-local Git service and a separate Redis queue database. The service exposes one synthetic read-only Git repository and fixture responses for the GitLab read API. The listed task starts with no saved route. The real Worker consumes it from BullMQ, freezes the AX route and uses the real control-plane and Guest Router APIs. PostgreSQL and the fixture API provide the terminal status, pinned image and Actor/template provenance, controlled completion, request count, and credential reservation count. The unlisted task takes the Docker route and leaves no controlled launch or additional request. This fixture does not launch a Docker agent for the negative case.

The turn uses a synthetic project API key. It covers neither GitLab webhooks, report delivery, interactive takeover nor OAuth. Actor egress is configured through the pinned AX Control policy; the fixture's proxy only forwards to loopback and its Git service exposes no external upstream. The probe reads the same Actor UID's installed policy through the authenticated Substrate API and checks exactly the synthetic Git hostname and the proxy Service /32. The proxy must see a rejected non-fixture authority. It does not send a public-network connectivity probe.
