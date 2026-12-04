# Isolated worker image cache

The [Verify AX worker image cache](../../.github/workflows/ax-worker-image-cache.yml)
workflow copies a synthetic OCI index between two disposable registries with
digest preservation and compares the raw indexes. The pinned Substrate
gVisor runtime then uses both immutable references on one dedicated worker.

The mirror template's Golden Actor warms the image and must produce a unique
cache miss and completed pull. The origin template produces its own Golden
Tag and cache hit, which the fixture records separately. A fresh Actor using
the origin reference must then produce another hit on the same atelet and
worker, with no additional miss or pull. The fresh Actor is created with no snapshot before the origin Golden exists.
The fixture checks that it cold-boots with no external snapshot and confirms
object and assignment cleanup.

The fixture records completed OCI HTTP requests at the origin, grouped by
method, path and status. It rejects any successful origin blob download.
Metadata requests are reported separately from layer pulls.
The fixture uses synthetic Actors and disposable infrastructure.

## Published Nightly AX Runner preflight

Run the same workflow manually and enter a published `v0.0.0-nightly.YYYYMMDD`
tag in **Nightly tag**. A blank value runs the synthetic cache fixture. The
manual preflight verifies the Release asset digest, the source revision, the
immutable core and AX references, and the AX image's core runner link.

In the disposable Kind cluster, one gVisor worker cold-pulls the exact AX
Runner from GHCR. A fresh Actor runs `codex --version` from the image and
exposes readiness only after the command exits successfully. The artifact
records the image identity, pull result, guest version and exit status, and
Actor deletion and worker release separately. This checks a GitHub-hosted
environment and does not establish download performance on another network.
