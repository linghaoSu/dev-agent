/** A persisted native publication may have succeeded remotely. Reconcile it before sending another write. */
export class SubstratePublicationPending extends Error {}
