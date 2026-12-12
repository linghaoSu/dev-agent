// Bound over the external runtime adapter only. Startup, the queue, the Worker,
// claim/heartbeat/finalization and TERM must all run in the shipped server.
export function loadSubstrateRuntime({ store }) {
  return {
    requiresWorkerShutdown: true,
    close: async () => {},
    dispatcher: {
      supportsScope: () => true,
      supports: () => true,
      requiresInitialReview: () => true,
      async dispatch(task, owner, _prompt, checkClaim, signal) {
        const current = await checkClaim();
        if (current.runOwner !== owner) throw Error("No live claim");
        await store.addLog(task.id, "system", "Fixture waiting for native dispatch");
        await new Promise((_, reject) => {
          signal.throwIfAborted();
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    },
  };
}
