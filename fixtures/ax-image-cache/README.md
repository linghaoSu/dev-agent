# Isolated worker image cache

The [Verify AX worker image cache](../../.github/workflows/ax-worker-image-cache.yml)
workflow copies a synthetic OCI index between two disposable registries with
digest preservation and compares the raw indexes. The pinned Substrate
gVisor runtime then uses both immutable references on one dedicated worker.

The mirror template's Golden Actor warms the image and must produce a unique
cache miss and completed pull. The origin template produces its own Golden
Tag and cache hit, which the fixture records separately. A fresh Actor using
the origin reference must then produce another hit on the same atelet and
worker, with no additional miss or pull. The origin template uses DATA-only snapshots and explicitly cold-boots from
DATA. The fixture confirms object and assignment cleanup.

The fixture records completed OCI HTTP requests at the origin, grouped by
method, path and status. It rejects any successful origin blob download.
Metadata requests are reported separately from layer pulls.
The fixture uses synthetic Actors and disposable infrastructure.
