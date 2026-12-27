import type { FastifyInstance } from "fastify";

export interface StartServerInput {
  reconcile: () => Promise<void>;
  startQueue: () => void;
  isClosing?: () => boolean;
  afterListen?: () => void;
  listen: () => Promise<unknown>;
  onError: (error: unknown) => Promise<void>;
  /**
   * Called every `slowReconcileWarnMs` while `reconcile()` is still running,
   * with the elapsed time. Startup reconciliation runs BEFORE the HTTP
   * listener, so a slow step is externally indistinguishable from a crash
   * (nginx keeps answering 502 with nothing in the container log). Emitting a
   * periodic warning turns "the server is dead" into "the server is stuck in
   * <step> for N minutes", which is what an operator needs.
   */
  onSlowReconcile?: (elapsedMs: number) => void;
  slowReconcileWarnMs?: number;
}

export const DEFAULT_SLOW_RECONCILE_WARN_MS = 30_000;

/** Keep the existing authenticated callback routes available until the worker settles. */
export function registerServerDrain(app: FastifyInstance, deps: {
  queue: { close(): Promise<void> };
  worker: { shutdown(): Promise<void> };
  stopBackground: () => Array<Promise<void> | undefined>;
}) {
  let closing = false;
  app.addHook("onRequest", async (request, reply) => {
    if (!closing) return;
    const route = request.routeOptions.url ?? "";
    // Container GitLab requests and the internal model proxies belong to jobs
    // already running. Cancellation and closing a terminal still need auth.
    if (route === "/api/v4" || route.startsWith("/api/v4/") || route === "/api/graphql" ||
        route === "/api/tasks/:taskId/cancel" || route === "/api/tasks/:taskId/session/close") return;
    const apiWrite = route.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (apiWrite || route === "/gitlab/webhook" || route === "/api/tasks/:taskId/session" ||
        route === "/api/credentials/:id/interactive-login/session") {
      return reply.code(503).header("retry-after", "5").send({ error: "Server draining, retry after restart" });
    }
  });
  return {
    isClosing: () => closing,
    async close() {
      closing = true;
      // Both queue lanes stop accepting jobs synchronously. Waiting on close
      // before signalling the worker would deadlock on a long-lived observer.
      const results = await Promise.allSettled([deps.queue.close(), deps.worker.shutdown(), ...deps.stopBackground()]);
      await app.close();
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    },
  };
}

export async function startServer({
  reconcile,
  startQueue,
  isClosing,
  afterListen,
  listen,
  onError,
  onSlowReconcile,
  slowReconcileWarnMs = DEFAULT_SLOW_RECONCILE_WARN_MS,
}: StartServerInput): Promise<void> {
  try {
    await withSlowWarning(reconcile, onSlowReconcile, slowReconcileWarnMs);
    if (isClosing?.()) return;
    startQueue();
    await listen();
    if (!isClosing?.()) afterListen?.();
  } catch (error) {
    await onError(error);
  }
}

/**
 * Runs `run()` while emitting `onSlow(elapsedMs)` every `intervalMs` for as
 * long as it is still running. The periodic shape is the whole point: any
 * pre-listener step that only reports its duration *after* finishing leaves
 * the operator with a silent log and an nginx 502 for the entire time it is
 * actually stuck. Shared with the startup credential migration in `index.ts`.
 */
export async function withSlowWarning<T>(
  run: () => Promise<T>,
  onSlow: ((elapsedMs: number) => void) | undefined,
  intervalMs: number,
): Promise<T> {
  if (!onSlow) {
    return run();
  }
  const startedAt = Date.now();
  const timer = setInterval(() => onSlow(Date.now() - startedAt), intervalMs);
  timer.unref?.();
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}
