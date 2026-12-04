# AX hover cache publication recovery

The publication coordinator uses a durable intent to identify the producer,
template, generation, and destination Tag. Only the caller that claims that
intent may send a create request. After an uncertain result, a recovered caller
inspects the original Tag and verifies its identity before recording the
publication. A missing Tag alone does not prove that a dispatched request
cannot still take effect.

An operation may be abandoned when the client proves it stopped before sending.
For a request that may already have reached Substrate, the separate operator
path requires independent quiescence evidence and checks that the name is
unoccupied. The producer must stay suspended through recovery.

A recorded publication is a receipt. A consumer still acquires a lease to
identify the Tag it may clone. PostgreSQL and gRPC fixtures cover recovery and
preservation of prior generations. The coordinator does not enable live cache
reuse by itself. An isolated AX deployment must verify reuse separately.
