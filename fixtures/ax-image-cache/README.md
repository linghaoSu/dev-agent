# Isolated worker image cache

The [Verify AX worker image cache](../../.github/workflows/ax-worker-image-cache.yml)
workflow builds a unique synthetic image for the disposable registry and uses
the pinned Substrate gVisor runtime on a dedicated single-worker pool.

The template's Golden Actor first warms the image. The fixture records the
verified Golden Tag separately and reads the actual image cache miss and
completed pull from atelet on the pool worker's node. A fresh user-side
Substrate Actor then boots the same image and must produce a new cache hit
on that same atelet without a new pull. Keeping the OCI boot and Golden
Tag receipts separate avoids counting a snapshot restore as a cache hit.

The probe makes a single warm resume attempt. Scheduler backpressure,
missing or truncated cache logs, a different worker, a failed image pull,
and unconfirmed object or assignment cleanup all fail the check. It uses
real OCI/cache operations, synthetic Actors, and no deployed AX credentials.
It does not prewarm a production image or validate browser startup.
