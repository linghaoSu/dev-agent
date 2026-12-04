import type { AxBrowserSlot, GridCreateReceipt, PendingBrowserSession, postgresAxBrowserSessions } from "./ax-browser-session-binding.ts";

type BrowserBindings = Pick<ReturnType<typeof postgresAxBrowserSessions>, "reserve" | "beginSlotDispatch" | "confirm" | "permitsCommand" | "markClosed" | "hasClosed" | "retireRejected">;

/** Leased by the trusted allocator. None of these values come from the Guest. */
export interface AxSeleniumDisplayLease {
  readonly nodeId: string;
  readonly displayId: string;
  readonly gridEndpoint: string;
  readonly previewWebSocket?: string;
  readonly slot?: AxBrowserSlot;
  stopPreview(signal?: AbortSignal): Promise<void>;
  observeCreated(receipt: GridCreateReceipt): Promise<void>;
  observeScreenshot(gridSessionId: string, payload: unknown): Promise<void>;
  /** Complete recording or reject while the lease is still retained. */
  finalizeRecording(gridSessionId: string, signal?: AbortSignal): Promise<void>;
  release(signal?: AbortSignal): Promise<void>;
}

export interface AxSeleniumAllocator {
  /** No bound capacity must return undefined, with no fallback display. */
  acquire(request: PendingBrowserSession): Promise<AxSeleniumDisplayLease | undefined>;
}

interface ActiveSession {
  readonly request: PendingBrowserSession;
  readonly receipt: GridCreateReceipt;
  readonly lease: AxSeleniumDisplayLease;
  closing?: Promise<void>;
  gridClosed?: true;
  observing?: Promise<boolean>;
  recordingFinalized?: true;
  providerReleased?: true;
  bindingClosed?: true;
  retiring?: Promise<void>;
}

// Default of ci-agent-selenium's SELENIUM_REQUEST_TIMEOUT_MS. A deployment
// using a larger CLI budget must give the private broker at least that budget.
const defaultTimeoutMs = 30_000;
const retirementTimeoutMs = 90_000;
const commandPath = /^\/session\/([a-f0-9]{32})(?:\/(?!\.{1,2}(?:\/|$))[a-zA-Z0-9_.-]+)*$/u;

function reject(status: number, message: string): Response {
  return Response.json({ value: { error: message } }, { status });
}

function dispatch(endpoint: string, method: string, path: string, timeoutMs: number, body?: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(endpoint.replace(/\/$/u, "") + path, {
    method, body, headers: body ? { "Content-Type": "application/json" } : undefined,
    redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

/** Single service process assembly. Terminal sweeps must resolve an exact task
 * request, never a writable Guest session file. Restart-safe allocator recovery
 * is needed before switching an existing shared deployment to this broker. */
export function createAxSeleniumBroker(bindings: BrowserBindings, allocator: AxSeleniumAllocator, options?: { timeoutMs?: number }) {
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < defaultTimeoutMs || timeoutMs > 300_000) {
    throw new Error("Invalid WebDriver broker timeout");
  }
  const active = new Map<string, ActiveSession>();
  const key = (input: PendingBrowserSession) => JSON.stringify([
    input.taskId, input.generation, input.runOwner, input.execution.task.atespace, input.execution.task.name,
    input.execution.executionId, input.execution.requestHash, input.execution.requestPath, input.execution.directory, input.requestId,
  ]);
  const sameSession = (entry: ActiveSession, id: string) => entry.receipt.gridSessionId === id;

  async function close(entry: ActiveSession, signal?: AbortSignal): Promise<void> {
    if (entry.gridClosed) return;
    if (entry.closing) return entry.closing;
    entry.closing = (async () => {
      const { lease, receipt } = entry;
      await entry.observing?.catch(() => undefined);
      signal?.throwIfAborted();
      await lease.stopPreview(signal);
      signal?.throwIfAborted();
      const closed = await dispatch(lease.gridEndpoint, "DELETE", `/session/${receipt.gridSessionId}`, timeoutMs, undefined, signal);
      const details: unknown = closed.ok ? null : await closed.json();
      const invalid = closed.status === 404 && (details as { value?: { error?: unknown } })?.value?.error === "invalid session id";
      signal?.throwIfAborted();
      if (!closed.ok && !invalid) throw new Error("Grid did not confirm browser close");
      entry.gridClosed = true;
    })();
    try {
      await entry.closing;
    } finally {
      entry.closing = undefined;
    }
  }

  async function retire(entry: ActiveSession, signal = AbortSignal.timeout(retirementTimeoutMs)): Promise<void> {
    if (entry.retiring) return entry.retiring;
    entry.retiring = (async () => {
      await close(entry, signal);
      signal.throwIfAborted();
      const { lease, receipt, request } = entry;
      if (!entry.recordingFinalized) {
        await lease.finalizeRecording(receipt.gridSessionId, signal);
        signal.throwIfAborted();
        entry.recordingFinalized = true;
      }
      if (lease.slot && !entry.providerReleased) {
        await lease.release(signal);
        signal.throwIfAborted();
        entry.providerReleased = true;
      }
      if (!entry.bindingClosed) {
        if (!await bindings.markClosed(request, receipt) &&
            !await bindings.retireRejected(request, "confirmed-no-session", lease.slot) &&
            !await bindings.hasClosed(request, receipt, lease.slot)) throw new Error("Browser close binding was not confirmed");
        entry.bindingClosed = true;
      }
      if (!lease.slot) await lease.release(signal);
      signal.throwIfAborted();
      active.delete(key(request));
    })();
    try {
      await entry.retiring;
    } finally {
      entry.retiring = undefined;
    }
  }

  return {
    async forward(input: PendingBrowserSession, method: string, path: string, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
      if (method === "GET" && path === "/status") {
        return Response.json({ value: { ready: true, message: "Browser broker available. Display capacity is checked on session creation." } });
      }
      if (method === "POST" && path === "/session") {
        const lease = await allocator.acquire(input);
        if (!lease) return reject(503, "no browser display available");
        const reserved = await bindings.reserve(input, lease.slot).catch(async error => {
          if (!lease.slot) await lease.release();
          throw error;
        });
        if (!reserved) {
          if (!lease.slot) await lease.release();
          return reject(409, "browser request already reserved or task is not ready");
        }
        if (lease.slot && !await bindings.beginSlotDispatch(input, lease.slot)) {
          await bindings.retireRejected(input, "not-dispatched", lease.slot);
          return reject(409, "browser dispatch is not available");
        }
        const response = await dispatch(lease.gridEndpoint, method, path, timeoutMs, body);
        // Keep uncertain dispatch fenced; release only after exact Grid close.
        if (!response.ok) {
          if (response.status === 400) {
            const error: { value?: { error?: unknown } } | undefined = await response.json().catch(() => undefined);
            if (error?.value?.error === "invalid argument" && await bindings.retireRejected(input, "confirmed-no-session", lease.slot)) {
              if (!lease.slot) await lease.release();
              return reject(400, "invalid argument");
            }
          }
          return reject(response.status, "Grid did not confirm browser creation");
        }
        const payload = await response.json() as { value?: { sessionId?: unknown; capabilities?: Record<string, unknown> } };
        const id = payload?.value?.sessionId;
        if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id)) return reject(502, "unknown Grid session");
        const receipt = { gridSessionId: id, displayId: lease.displayId };
        const entry: ActiveSession = { lease, request: input, receipt };
        active.set(key(input), entry);
        entry.observing = (async () => {
          if (!await bindings.confirm(input, receipt, lease.slot) || entry.closing || !await bindings.permitsCommand(input, receipt)) return false;
          await lease.observeCreated(receipt);
          return true;
        })();
        if (!await entry.observing || entry.closing || entry.gridClosed || !await bindings.permitsCommand(input, receipt)) {
          return reject(409, "browser binding is not available");
        }
        // The transport has no authenticated CDP/BiDi upgrade yet. Return
        // browser identity only; Grid/debugger/viewer URLs stay server-side.
        const capabilities: Record<string, string> = {};
        for (const name of ["browserName", "browserVersion", "platformName"]) {
          const value = payload.value?.capabilities?.[name];
          if (typeof value === "string") capabilities[name] = value;
        }
        return Response.json({ value: { sessionId: id, capabilities } }, { status: response.status });
      }

      const matched = commandPath.exec(path);
      const session = active.get(key(input));
      const ending = session && method === "DELETE" && path === `/session/${session.receipt.gridSessionId}`;
      if (!session || !matched || !sameSession(session, matched[1]!) ||
          !await bindings.permitsCommand(input, session.receipt) || (!ending && (session.closing || session.gridClosed))) {
        return reject(404, "invalid session id");
      }
      if (ending) {
        await close(session);
        // A slow recorder must not hold the WebDriver DELETE response. The
        // binding stays open until exact finalization and release settle.
        void retire(session).catch(() => undefined);
        return Response.json({ value: null });
      }
      const response = await dispatch(session.lease.gridEndpoint, method, path, timeoutMs, body);
      if (response.ok && method === "GET" && path.endsWith("/screenshot")) {
        await session.lease.observeScreenshot(session.receipt.gridSessionId, await response.clone().json());
      }
      return response;
    },

    /** Used only after the durable terminal sweep claims and restores this lease. */
    async retireRestored(request: PendingBrowserSession, receipt: GridCreateReceipt, lease: AxSeleniumDisplayLease, signal: AbortSignal): Promise<void> {
      const keyForRequest = key(request);
      const entry = active.get(keyForRequest) ?? { request, receipt, lease };
      if (receipt.displayId !== lease.displayId || !sameSession(entry, receipt.gridSessionId) ||
          entry.lease.displayId !== receipt.displayId) {
        throw new Error("Browser retirement differs from the exact active lease");
      }
      signal.throwIfAborted();
      // Keep confirmed recording and release progress on this exact lease until
      // the binding acknowledges closure. Provisioners must also make these
      // steps idempotent when the whole broker process restarts.
      active.set(keyForRequest, entry);
      await retire(entry, signal);
      signal.throwIfAborted();
    },

    async retireTerminal(taskId: string, isTerminal: (request: PendingBrowserSession) => Promise<boolean>): Promise<void> {
      const entries = [...active.values()].filter(entry => entry.request.taskId === taskId);
      for (const session of entries) {
        if (await isTerminal(session.request)) await retire(session);
      }
    },
  };
}
