# Isolated Substrate DATA cache check

The **Verify Substrate data tag reuse** workflow uses the pinned public Substrate
source and a disposable GitHub-hosted Kind cluster. It needs no deployment
credentials. The upstream demo image runs a file counter over a gVisor durable
directory. The fixture checks that Substrate can:

- Suspend a producer and copy its DATA into an atespace-scoped Tag with the
  producer and template UIDs.
- Keep a first-generation reader resumable while a distinct replacement is
  published. The suspended reader yields capacity during replacement.
- Recover the replacement by its reserved name after discarding a successful
  CreateTag reply. Two fresh actors cold-boot from the replacement and read
  its distinct counter. The earlier reader resumes its own counter and the
  original Tag retains its UID.
- Remove all reader actors before removing both Tags.

The separate TLS gRPC and PostgreSQL fixtures cover transport errors, durable
publication intent, default generation selection, and active reader leases.
The Kind fixture exercises real actors and Tags without the application hover
task or a production cluster.
