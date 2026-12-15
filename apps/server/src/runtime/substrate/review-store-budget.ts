// The Actor starts its own install clock only after startup and input delivery.
// Reserve bounded time around that clock for cold start, receipt and Tag publication.
export const reviewStoreDeliveryMs = 60_000;
export const reviewStoreWaitMs = 300_000 + reviewStoreDeliveryMs + 5_000;
