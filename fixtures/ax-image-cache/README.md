# Isolated worker image cache

The [Verify AX worker image cache](../../.github/workflows/ax-worker-image-cache.yml)
workflow copies a synthetic OCI index between two disposable registries with
digest preservation and compares the raw indexes. The pinned Substrate
gVisor runtime then uses both immutable references on one dedicated worker.

The mirror template's Golden Actor warms the image and must produce a unique
cache miss and completed pull. The origin template produces its own Golden
Tag and cache hit, which the fixture records separately. A fresh Actor using
the origin reference must then produce another hit on the same atelet and
worker, with no additional miss or pull. The fixture verifies that it has no
source tag or external snapshot and confirms object and assignment cleanup.

The origin registry's access log must contain no additional OCI HTTP requests
during the rehearsal. This measures requests received by the registry.
The fixture uses synthetic Actors and disposable infrastructure.
