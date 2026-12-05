import type { GridCreateReceipt, PendingBrowserSession, postgresAxBrowserSessions } from "./ax-browser-session-binding.ts";

import { setTimeout as delay } from "node:timers/promises";
import { brokerCdpUrl, seleniumWebDriverCommand, upstreamCdp } from "./ax-selenium-webdriver-policy.ts";

type BrowserBindings = Pick<ReturnType<typeof postgresAxBrowserSessions>, "reserve" | "confirm" | "permitsCommand" | "markClosed" | "hasClosed" | "retireRejected" | "readReservation">;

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

interface BrowserAttempt {
  readonly request: PendingBrowserSession;
  readonly lease: AxSeleniumDisplayLease;
  session?: {
    receipt: GridCreateReceipt;
    cdp?: { endpoint: URL; closed: AbortController };
    ready?: Promise<boolean>;
    exposed?: true;
    observations: Set<Promise<Response>>;
    closing?: Promise<void>;
    gridClosed?: true;
    recordingFinalized?: true;
  };
  rejected?: "not-dispatched" | "confirmed-no-session";
  releaseAcknowledged?: true;
  retirementRequested?: true;
  retiring?: Promise<void>;
  retrying?: Promise<void>;
}

// Default of ci-agent-selenium's SELENIUM_REQUEST_TIMEOUT_MS. A deployment
// using a larger CLI budget must give the private broker at least that budget.
const defaultTimeoutMs = 30_000;

function reject(status: number, message: string): Response {
  return Response.json({ value: { error: message } }, { status });
}

function dispatch(endpoint: string, method: string, path: string, timeoutMs: number, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
  return fetch(endpoint.replace(/\/$/u, "") + path, {
    method, body, headers: body ? { "Content-Type": "application/json" } : undefined,
    redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  });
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
  const attempts = new Map<string, BrowserAttempt>();
  const creating = new Set<string>();
  const ownerKey = (input: PendingBrowserSession) => JSON.stringify([
    input.taskId, input.generation, input.runOwner, input.execution.task.atespace, input.execution.task.name,
    input.execution.executionId, input.execution.requestHash, input.execution.requestPath, input.execution.directory,
  ]);
  const key = (input: PendingBrowserSession) => JSON.stringify([ownerKey(input), input.requestId]);

  async function close({ lease, session }: BrowserAttempt): Promise<void> {
    if (!session || session.gridClosed) return;
    if (session.closing) return session.closing;
    session.closing = (async () => {
      session.cdp?.closed.abort();
      await session.ready?.catch(() => undefined);
      await Promise.allSettled(session.observations);
      await lease.stopPreview();
      const closed = await dispatch(lease.gridEndpoint, "DELETE", `/session/${session.receipt.gridSessionId}`, timeoutMs);
      const details: unknown = closed.ok ? null : await closed.json();
      const invalid = closed.status === 404 && (details as { value?: { error?: unknown } })?.value?.error === "invalid session id";
      if (!closed.ok && !invalid) throw new Error("Grid did not confirm browser close");
      session.gridClosed = true;
    })();
    try {
      await session.closing;
    } catch (error) {
      // Reopening always requires fresh authorization of the same live page.
      if (session.cdp) session.cdp.closed = new AbortController();
      throw error;
    } finally {
      session.closing = undefined;
    }
  }

  async function retire(entry: BrowserAttempt): Promise<void> {
    if (entry.retiring) return entry.retiring;
    const { lease, request, session, rejected } = entry;
    if (!session && !rejected) return; // Create may have reached Grid.
    entry.retiring = (async () => {
      if (session) {
        await close(entry);
        if (!session.recordingFinalized) {
          await lease.finalizeRecording(session.receipt.gridSessionId);
          session.recordingFinalized = true;
        }
      } else {
        const reservation = await bindings.readReservation(request, lease);
        if (reservation?.gridSessionId && !reservation.closedAt) throw new Error("Browser reservation has a live session");
      }
      if (!entry.releaseAcknowledged) {
        await releaseExact(lease);
        entry.releaseAcknowledged = true;
      }
      if (session && !await bindings.markClosed(request, session.receipt) &&
          !await bindings.retireRejected(request, "confirmed-no-session", lease) &&
          !await bindings.hasClosed(request, session.receipt, lease)) throw new Error("Browser close binding was not confirmed");
      if (rejected && !await bindings.retireRejected(request, rejected, lease)) {
        const reservation = await bindings.readReservation(request, lease);
        if (reservation && !reservation.closedAt) throw new Error("Browser rejection binding was not confirmed");
      }
      attempts.delete(key(request));
    })();
    try {
      await entry.retiring;
    } finally {
      entry.retiring = undefined;
    }
  }

  function scheduleRetire(entry: BrowserAttempt): void {
    if (attempts.get(key(entry.request)) !== entry || entry.retrying) return;
    entry.retirementRequested = true;
    entry.retrying = retire(entry).catch(async () => {
      await delay(250, undefined, { ref: false });
      if (attempts.get(key(entry.request)) === entry) await retire(entry);
    }).catch(() => { /* A later request or terminal sweep can join this exact entry. */ })
      .finally(() => { entry.retrying = undefined; });
  }

  return {
    async resolveCdp(input: PendingBrowserSession, sessionId: string) {
      const entry = attempts.get(key(input));
      const session = entry?.session;
      const cdp = session?.cdp;
      if (!entry || !session?.exposed || !cdp || session.receipt.gridSessionId !== sessionId || session.closing || cdp.closed.signal.aborted ||
          !await bindings.permitsCommand(input, session.receipt) || cdp.closed.signal.aborted) return undefined;
      const closed = cdp.closed.signal;
      const window = await dispatch(entry.lease.gridEndpoint, "GET", `/session/${sessionId}/window`, timeoutMs);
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
        const owner = ownerKey(input);
        if (creating.has(owner)) return reject(409, "browser creation is in progress");
        creating.add(owner);
        try {
          for (const entry of attempts.values()) {
            if (ownerKey(entry.request) === owner && (entry.rejected || entry.retirementRequested)) await retire(entry);
          }
          if (attempts.has(key(input))) return reject(409, "browser request already reserved or task is not ready");
          return await create(input, body);
        } finally {
          creating.delete(owner);
        }
      }
      const command = seleniumWebDriverCommand(method, path);
      const entry = attempts.get(key(input));
      const session = entry?.session;
      if (!command || !entry || !session?.exposed || session.receipt.gridSessionId !== command.sessionId ||
          !await bindings.permitsCommand(input, session.receipt)) return reject(404, "invalid session id");
      if (method === "DELETE" && path === `/session/${command.sessionId}`) {
        await close(entry);
        scheduleRetire(entry);
        return Response.json({ value: null });
      }
      if (session.closing || session.gridClosed) return reject(404, "invalid session id");
      const response = dispatch(entry.lease.gridEndpoint, method, path, timeoutMs, body);
      if (!command.screenshot) return response;
      const observed = response.then(async result => {
        if (result.ok) await entry.lease.observeScreenshot(command.sessionId, await result.clone().json());
        return result;
      });
      session.observations.add(observed);
      try { return await observed; } finally { session.observations.delete(observed); }
    },

    async retireTerminal(taskId: string, isTerminal: (request: PendingBrowserSession) => Promise<boolean>): Promise<void> {
      const failures: unknown[] = [];
      for (const entry of [...attempts.values()]) {
        try {
          if (entry.request.taskId === taskId && await isTerminal(entry.request)) await retire(entry);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Browser retirement remained unconfirmed");
    },
  };

  async function create(input: PendingBrowserSession, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
    const lease = await allocator.acquire(input);
    if (!lease) return reject(503, "no browser display available");
    const entry: BrowserAttempt = { lease, request: input };
    attempts.set(key(input), entry);
    try {
      if (!await bindings.reserve(input, lease)) {
        entry.rejected = "not-dispatched";
        await retire(entry);
        return reject(409, "browser request already reserved or task is not ready");
      }
    } catch (error) {
      entry.rejected = "not-dispatched";
      scheduleRetire(entry);
      throw error;
    }
    const response = await dispatch(lease.gridEndpoint, "POST", "/session", timeoutMs, body);
    if (!response.ok) {
      if (response.status === 400) {
        const error: { value?: { error?: unknown } } | undefined = await response.json().catch(() => undefined);
        if (error?.value?.error === "invalid argument") {
          entry.rejected = "confirmed-no-session";
          scheduleRetire(entry);
          return reject(400, "invalid argument");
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
    const session: NonNullable<BrowserAttempt["session"]> = { receipt, cdp, observations: new Set() };
    entry.session = session;
    session.ready = (async () => {
      if (!await bindings.confirm(input, receipt, lease) || session.closing || !await bindings.permitsCommand(input, receipt)) return false;
      await lease.observeCreated(receipt);
      return true;
    })();
    try {
      if (!await session.ready || !await bindings.permitsCommand(input, receipt) || session.closing || session.gridClosed) {
        scheduleRetire(entry);
        return reject(409, "browser binding is not available");
      }
    } catch (error) {
      scheduleRetire(entry);
      throw error;
    }
    session.exposed = true;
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
}
