import type { GridCreateReceipt, PendingBrowserSession, postgresAxBrowserSessions } from "./ax-browser-session-binding.ts";

type BrowserBindings = Pick<ReturnType<typeof postgresAxBrowserSessions>, "reserve" | "confirm" | "permitsCommand" | "markClosed" | "hasClosed" | "retireRejected">;

export interface AxSeleniumReleaseReceipt { nodeId: string; displayId: string }

/** Leased by the trusted allocator. None of these values come from the Guest. */
export interface AxSeleniumDisplayLease {
  readonly nodeId: string;
  readonly displayId: string;
  readonly gridEndpoint: string;
  stopPreview(): Promise<void>;
  observeCreated(receipt: GridCreateReceipt): Promise<void>;
  observeScreenshot(gridSessionId: string, payload: unknown): Promise<void>;
  /** Complete recording or reject while the lease is still retained. */
  finalizeRecording(gridSessionId: string): Promise<void>;
  /** Release only this lease identity and acknowledge the same identity on a
   * retry. A lost response must never release a reassigned display. */
  release(target: AxSeleniumReleaseReceipt): Promise<AxSeleniumReleaseReceipt>;
}

export interface AxSeleniumAllocator {
  /** No bound capacity must return undefined, with no fallback display. */
  acquire(request: PendingBrowserSession): Promise<AxSeleniumDisplayLease | undefined>;
}

interface ActiveSession {
  readonly request: PendingBrowserSession;
  readonly receipt: GridCreateReceipt;
  readonly lease: AxSeleniumDisplayLease;
  readonly cdp?: { endpoint: URL; closed: AbortController };
  closing?: Promise<void>;
  gridClosed?: true;
  observing?: Promise<boolean>;
  recordingFinalized?: true;
  releaseAcknowledged?: true;
  bindingClosed?: true;
  retiring?: Promise<void>;
}

// Default of ci-agent-selenium's SELENIUM_REQUEST_TIMEOUT_MS. A deployment
// using a larger CLI budget must give the private broker at least that budget.
const defaultTimeoutMs = 30_000;
const commandPath = /^\/session\/([a-f0-9]{32})(?:\/(?!\.{1,2}(?:\/|$))[a-zA-Z0-9_.-]+)*$/u;

function reject(status: number, message: string): Response {
  return Response.json({ value: { error: message } }, { status });
}

function dispatch(endpoint: string, method: string, path: string, timeoutMs: number, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
  return fetch(endpoint.replace(/\/$/u, "") + path, {
    method, body, headers: body ? { "Content-Type": "application/json" } : undefined,
    redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Grid can advertise a container-local hostname. Retain only a supported
 * path for this exact session and use the trusted allocator's authority. */
function upstreamCdp(grid: string, id: string, candidate: unknown): URL | undefined {
  if (typeof candidate !== "string") return undefined;
  try {
    const offered = new URL(candidate);
    if (!["ws:", "wss:"].includes(offered.protocol) || offered.username || offered.password || offered.search || offered.hash ||
        ![`/session/${id}/se/cdp`, `/wd/hub/session/${id}/se/cdp`].includes(offered.pathname)) return undefined;
    const upstream = new URL(offered.pathname, grid);
    if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password) return undefined;
    upstream.protocol = upstream.protocol === "https:" ? "wss:" : "ws:";
    return upstream;
  } catch {
    return undefined;
  }
}

function brokerCdpUrl(url: string, sessionId: string): string | undefined {
  try {
    const endpoint = new URL(url);
    if (["ws:", "wss:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
        endpoint.pathname.endsWith(`/session/${sessionId}/se/cdp`)) return endpoint.href;
  } catch {
    // A deployment whose control URL is invalid must not advertise CDP.
  }
  return undefined;
}

async function releaseExact(lease: AxSeleniumDisplayLease): Promise<void> {
  const target = { nodeId: lease.nodeId, displayId: lease.displayId };
  const receipt = await lease.release(target);
  if (receipt?.nodeId !== target.nodeId || receipt.displayId !== target.displayId) {
    throw new Error("Original browser lease release was not acknowledged");
  }
}

/** Single service process assembly. Terminal sweeps must resolve an exact task
 * request, never a writable Guest session file. Restart-safe allocator recovery
 * is needed before switching an existing shared deployment to this broker. */
export function createAxSeleniumBroker(bindings: BrowserBindings, allocator: AxSeleniumAllocator, options?: {
  timeoutMs?: number;
  /** Deployment's authenticated CDP listener, supplied only when mounted. */
  cdpUrlForSession?: (sessionId: string) => string;
}) {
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

  async function close(entry: ActiveSession): Promise<void> {
    if (entry.gridClosed) return;
    if (entry.closing) return entry.closing;
    entry.closing = (async () => {
      const { lease, receipt } = entry;
      entry.cdp?.closed.abort();
      await entry.observing?.catch(() => undefined);
      await lease.stopPreview();
      const closed = await dispatch(lease.gridEndpoint, "DELETE", `/session/${receipt.gridSessionId}`, timeoutMs);
      const details: unknown = closed.ok ? null : await closed.json();
      const invalid = closed.status === 404 && (details as { value?: { error?: unknown } })?.value?.error === "invalid session id";
      if (!closed.ok && !invalid) throw new Error("Grid did not confirm browser close");
      entry.gridClosed = true;
    })();
    try {
      await entry.closing;
    } catch (error) {
      // Old control sockets stay closed. If Grid still owns the session, an
      // independently authorized new handshake can use its original binding.
      if (entry.cdp) entry.cdp.closed = new AbortController();
      throw error;
    } finally {
      entry.closing = undefined;
    }
  }

  async function retire(entry: ActiveSession): Promise<void> {
    if (entry.retiring) return entry.retiring;
    entry.retiring = (async () => {
      await close(entry);
      const { lease, receipt, request } = entry;
      if (!entry.recordingFinalized) {
        await lease.finalizeRecording(receipt.gridSessionId);
        entry.recordingFinalized = true;
      }
      if (!entry.releaseAcknowledged) {
        await releaseExact(lease);
        entry.releaseAcknowledged = true;
      }
      if (!entry.bindingClosed) {
        if (!await bindings.markClosed(request, receipt) &&
            !await bindings.retireRejected(request, "confirmed-no-session") &&
            !await bindings.hasClosed(request, receipt)) throw new Error("Browser close binding was not confirmed");
        entry.bindingClosed = true;
      }
      active.delete(key(request));
    })();
    try {
      await entry.retiring;
    } finally {
      entry.retiring = undefined;
    }
  }

  return {
    async resolveCdp(input: PendingBrowserSession, sessionId: string) {
      const session = active.get(key(input));
      const cdp = session?.cdp;
      if (!session || !cdp || !sameSession(session, sessionId) || session.closing || cdp.closed.signal.aborted ||
          !await bindings.permitsCommand(input, session.receipt) || cdp.closed.signal.aborted) return undefined;
      const closed = cdp.closed.signal;
      const window = await dispatch(session.lease.gridEndpoint, "GET", `/session/${sessionId}/window`, timeoutMs);
      const value: unknown = window.ok ? (await window.json() as { value?: unknown })?.value : undefined;
      const pageTargetId = typeof value === "string" && /^(?:CDwindow-)?([a-f0-9]{32})$/iu.exec(value)?.[1];
      if (!pageTargetId || closed.aborted || cdp.closed.signal !== closed) return undefined;
      return { endpoint: cdp.endpoint.href, pageTargetId, closed };
    },
    async forward(input: PendingBrowserSession, method: string, path: string, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
      if (method === "GET" && path === "/status") {
        return Response.json({ value: { ready: true, message: "Browser broker available. Display capacity is checked on session creation." } });
      }
      if (method === "POST" && path === "/session") {
        const lease = await allocator.acquire(input);
        if (!lease) return reject(503, "no browser display available");
        const reserved = await bindings.reserve(input).catch(async error => {
          try {
            await releaseExact(lease);
          } catch (releaseError) {
            throw new AggregateError([error, releaseError], "Browser reservation and lease release failed");
          }
          throw error;
        });
        if (!reserved) {
          await releaseExact(lease);
          return reject(409, "browser request already reserved or task is not ready");
        }
        const response = await dispatch(lease.gridEndpoint, method, path, timeoutMs, body);
        // Keep uncertain dispatch fenced; release only after exact Grid close.
        if (!response.ok) {
          if (response.status === 400) {
            const error: { value?: { error?: unknown } } | undefined = await response.json().catch(() => undefined);
            if (error?.value?.error === "invalid argument") {
              await releaseExact(lease);
              if (await bindings.retireRejected(input, "confirmed-no-session")) return reject(400, "invalid argument");
            }
          }
          return reject(response.status, "Grid did not confirm browser creation");
        }
        const payload = await response.json() as { value?: { sessionId?: unknown; capabilities?: Record<string, unknown> } };
        const id = payload?.value?.sessionId;
        if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id)) return reject(502, "unknown Grid session");
        const receipt = { gridSessionId: id, displayId: lease.displayId };
        const endpoint = options?.cdpUrlForSession && upstreamCdp(lease.gridEndpoint, id, payload?.value?.capabilities?.["se:cdp"]);
        const cdp = endpoint ? { endpoint, closed: new AbortController() } : undefined;
        const entry: ActiveSession = { lease, request: input, receipt, cdp };
        active.set(key(input), entry);
        entry.observing = (async () => {
          if (!await bindings.confirm(input, receipt) || entry.closing || !await bindings.permitsCommand(input, receipt)) return false;
          await lease.observeCreated(receipt);
          return true;
        })();
        if (!await entry.observing || entry.closing || entry.gridClosed || !await bindings.permitsCommand(input, receipt)) {
          return reject(409, "browser binding is not available");
        }
        // Grid/debugger/viewer URLs stay server-side.
        const capabilities: Record<string, string> = {};
        for (const name of ["browserName", "browserVersion", "platformName"]) {
          const value = payload.value?.capabilities?.[name];
          if (typeof value === "string") capabilities[name] = value;
        }
        const publicCdp = options?.cdpUrlForSession && cdp && brokerCdpUrl(options.cdpUrlForSession(id), id);
        if (publicCdp) capabilities["se:cdp"] = publicCdp;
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

    async retireTerminal(taskId: string, isTerminal: (request: PendingBrowserSession) => Promise<boolean>): Promise<void> {
      const entries = [...active.values()].filter(entry => entry.request.taskId === taskId);
      const failures: unknown[] = [];
      for (const session of entries) {
        try {
          if (await isTerminal(session.request)) await retire(session);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Browser retirement remained unconfirmed");
    },
  };
}
