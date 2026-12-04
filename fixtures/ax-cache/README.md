# Isolated AX DATA cache check

The **Verify AX DATA cache reuse** workflow uses the pinned public Substrate
source and a disposable GitHub-hosted Kind cluster. It needs no deployment
credentials. The upstream demo image runs a file counter over a gVisor durable
directory. The fixture checks that Substrate:

- Persists the suspended producer as DATA and copies that DATA into an
  atespace-scoped Tag with the producer and template UIDs.
- Reads the Tag by its reserved name after discarding the CreateTag return value.
- Restores two fresh cold-boot actors from the same Tag after deleting the
  producer. Both inherit the file counter and begin with fresh process memory.
- Removes both clone actors before removing the Tag.

The product's separate TLS gRPC and PostgreSQL fixtures cover transport errors,
the durable publication intent and reader leases. This check does not exercise
the app's hover task, a deployed AX environment, or concurrent production
traffic.
