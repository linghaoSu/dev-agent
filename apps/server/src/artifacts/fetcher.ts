import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { URL } from "node:url";

import type { ArtifactRegistry } from "./registry.ts";
import type { ArtifactBlobStore } from "./store.ts";
import {
  ArtifactError,
  type ArtifactSourceRecord,
  type ArtifactsConfig,
} from "./types.ts";

export type FetchFn = (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    /** Socket connect timeout in ms (default from ArtifactsConfig.connectTimeoutMs). */
    connectTimeoutMs?: number;
  },
) => Promise<{
  status: number;
  headers: HeadersLike;
  body: AsyncIterable<Buffer | string> | NodeJS.ReadableStream;
}>;

export interface HeadersLike {
  get(name: string): string | null;
}

export class ArtifactFetcher {
  private readonly inFlight = new Map<string, Promise<ArtifactSourceRecord>>();

  constructor(
    private readonly registry: ArtifactRegistry,
    private readonly store: ArtifactBlobStore,
    private readonly config: ArtifactsConfig,
    private readonly fetchImpl: FetchFn = defaultFetch,
  ) {}

  async sync(sourceId: string): Promise<ArtifactSourceRecord> {
    const source = await this.registry.get(sourceId);
    if (!source) {
      throw new ArtifactError("missing", `source not found: ${sourceId}`);
    }
    // Single snapshot for in-flight key AND download — never re-read mid-flight.
    // Key by sourceId+url+generation so reconfigure / ABA does not join a stale promise.
    const flightKey = `${sourceId}\0${source.url}\0${source.generation ?? 0}`;
    const existing = this.inFlight.get(flightKey);
    if (existing) {
      return existing;
    }
    // Drop any older in-flight entry for the same source under a different config.
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(`${sourceId}\0`) && key !== flightKey) {
        this.inFlight.delete(key);
      }
    }
    const run = this.syncOnce(source).finally(() => {
      this.inFlight.delete(flightKey);
    });
    this.inFlight.set(flightKey, run);
    return run;
  }

  async syncDueSources(
    now = Date.now(),
    syncSource: (sourceId: string) => Promise<ArtifactSourceRecord> = (sourceId) => this.sync(sourceId),
  ): Promise<void> {
    const sources = await this.registry.list();
    for (const source of sources) {
      if (!source.enabled || source.intervalMs <= 0) {
        continue;
      }
      const last = source.lastCheckedAt ? Date.parse(source.lastCheckedAt) : 0;
      if (!Number.isFinite(last) || now - last >= source.intervalMs) {
        try {
          await syncSource(source.sourceId);
        } catch {
          // lastError already recorded; continue other sources
        }
      }
    }
  }

  /**
   * Download using the frozen source snapshot from `sync()` (same read as the in-flight key).
   * Commit is still CAS-protected against concurrent URL/generation changes.
   */
  private async syncOnce(source: ArtifactSourceRecord): Promise<ArtifactSourceRecord> {
    const sourceId = source.sourceId;
    const urlAtStart = source.url;
    const generationAtStart = source.generation ?? 0;
    const etagAtStart = source.lastEtag;
    const digestAtStart = source.currentDigest;
    const checkMethod = source.checkMethod;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.syncTimeoutMs);
    try {
      validateRawUrl(urlAtStart, this.config);

      let response = await this.fetchWithOptionalEtag({
        url: urlAtStart,
        etag: checkMethod === "etag" ? etagAtStart : undefined,
        signal: controller.signal,
      });

      // 304 with missing local blob cannot self-heal — force full download without If-None-Match.
      if (
        response.status === 304 &&
        digestAtStart &&
        !(await this.store.has(digestAtStart))
      ) {
        response = await this.fetchWithOptionalEtag({
          url: urlAtStart,
          etag: undefined,
          signal: controller.signal,
        });
      }

      const checkedAt = new Date().toISOString();

      if (response.status === 304) {
        await discardResponseBody(response.body);
        return await this.commitSyncResult(sourceId, urlAtStart, generationAtStart, {
          lastCheckedAt: checkedAt,
          lastError: undefined,
        });
      }

      if (response.status < 200 || response.status >= 300) {
        await discardResponseBody(response.body);
        throw new ArtifactError(
          "unavailable",
          `upstream returned HTTP ${response.status}`,
        );
      }

      const etag = response.headers.get("etag") ?? undefined;
      const { digest } = await this.store.publishFromStream(
        response.body as import("node:stream").Readable,
      );

      // A 200 response defines the current pointer. Keeping the previous ETag
      // when this response has none would let a later 304 validate against an
      // ETag that no longer describes `currentDigest`, pinning tasks to the
      // wrong version. Clear it instead and fall back to full downloads.
      if (digestAtStart === digest) {
        return await this.commitSyncResult(sourceId, urlAtStart, generationAtStart, {
          lastCheckedAt: checkedAt,
          lastSyncedAt: checkedAt,
          lastEtag: etag,
          lastError: undefined,
        });
      }

      return await this.commitSyncResult(sourceId, urlAtStart, generationAtStart, {
        currentDigest: digest,
        lastCheckedAt: checkedAt,
        lastSyncedAt: checkedAt,
        lastEtag: etag,
        lastError: undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? sanitizeErrorMessage(error.message) : "sync failed";
      try {
        // Only record error if URL still matches (avoid clobbering a concurrent reconfigure).
        await this.commitSyncResult(sourceId, urlAtStart, generationAtStart, {
          lastCheckedAt: new Date().toISOString(),
          lastError: message,
        }, { allowMissing: true });
      } catch {
        // ignore secondary registry failure / URL race
      }
      if (error instanceof ArtifactError) {
        throw error;
      }
      throw new ArtifactError("unavailable", message);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchWithOptionalEtag(input: {
    url: string;
    etag?: string;
    signal: AbortSignal;
  }) {
    const headers: Record<string, string> = {
      "user-agent": "fe-agent-artifact-fetcher/1",
      accept: "*/*",
    };
    if (input.etag) {
      headers["if-none-match"] = input.etag;
    }
    return this.fetchImpl(input.url, {
      method: "GET",
      headers,
      signal: input.signal,
      connectTimeoutMs: this.config.connectTimeoutMs,
    });
  }

  /**
   * Apply registry patch only if the source URL still matches the sync snapshot.
   * Comparison + write run under the same registry lock (requireUrl CAS).
   */
  private async commitSyncResult(
    sourceId: string,
    urlAtStart: string,
    generationAtStart: number,
    patch: Parameters<ArtifactRegistry["updateSource"]>[1],
    _options?: { allowMissing?: boolean },
  ): Promise<ArtifactSourceRecord> {
    return this.registry.updateSource(sourceId, patch, {
      requireUrl: urlAtStart,
      requireGeneration: generationAtStart,
    });
  }
}

export function validateRawUrl(rawUrl: string, config: ArtifactsConfig): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ArtifactError("invalid-request", "raw url is not a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new ArtifactError("invalid-request", "raw url must not include userinfo");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ArtifactError("invalid-request", "raw url scheme must be http or https");
  }
  if (parsed.protocol === "http:" && !config.allowHttp) {
    throw new ArtifactError("invalid-request", "raw url must use https unless ARTIFACT_ALLOW_HTTP=1");
  }
  return parsed;
}

/** Drain/destroy a response body so failed syncs do not leak sockets. */
export async function discardResponseBody(
  body: AsyncIterable<Buffer | string> | NodeJS.ReadableStream | undefined,
): Promise<void> {
  if (!body) {
    return;
  }
  const stream = body as NodeJS.ReadableStream & {
    destroy?: (error?: Error) => void;
    resume?: () => void;
  };
  try {
    if (typeof stream.destroy === "function") {
      stream.destroy();
      return;
    }
    if (typeof stream.resume === "function") {
      stream.resume();
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _chunk of body as AsyncIterable<unknown>) {
      // discard
    }
  } catch {
    // ignore teardown errors
  }
}

function sanitizeErrorMessage(message: string): string {
  // Strip query strings that may contain signed tokens.
  return message.replace(/([?&][^=\s]+=)[^&\s]+/g, "$1***").slice(0, 300);
}

export async function defaultFetch(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    connectTimeoutMs?: number;
  },
): Promise<{
  status: number;
  headers: HeadersLike;
  body: NodeJS.ReadableStream;
}> {
  const parsed = new URL(url);
  const transport = parsed.protocol === "http:" ? httpRequest : httpsRequest;
  const connectTimeoutMs = init.connectTimeoutMs && init.connectTimeoutMs > 0
    ? init.connectTimeoutMs
    : 10_000;
  // Resolve once so DNS observes the task deadline and the socket uses that same
  // answer. The resolver itself cannot always be cancelled, so stop awaiting it
  // when the overall sync deadline expires.
  const answers = await resolveArtifactHost(parsed.hostname, init.signal);
  const pinned = answers[0]!;
  return new Promise((resolve, reject) => {
    const req = transport(
      {
        protocol: parsed.protocol,
        hostname: pinned.address,
        servername: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method ?? "GET",
        headers: {
          ...init.headers,
          host: parsed.host,
        },
        timeout: connectTimeoutMs,
        family: pinned.family,
      },
      (res: IncomingMessage) => {
        const headers: HeadersLike = {
          get(name: string) {
            const value = res.headers[name.toLowerCase()];
            if (Array.isArray(value)) {
              return value[0] ?? null;
            }
            return value ?? null;
          },
        };
        resolve({
          status: res.statusCode ?? 0,
          headers,
          body: res,
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("connect timeout"));
    });
    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error("aborted"));
      } else {
        init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
      }
    }
    // No redirects: node http does not follow redirects by default.
    req.end();
  });
}

export interface ArtifactDnsAnswer {
  address: string;
  family: number;
}

export type ArtifactDnsLookup = (hostname: string) => Promise<ArtifactDnsAnswer[]>;

/** Resolve once so the selected address remains pinned for the socket connect. */
export async function resolveArtifactHost(
  hostname: string,
  signal?: AbortSignal,
  lookupImpl: ArtifactDnsLookup = defaultArtifactDnsLookup,
): Promise<ArtifactDnsAnswer[]> {
  // Do not start an uncancellable lookup after the caller's deadline. Starting
  // it first would leave its later rejection unobserved when awaitWithAbort
  // returns immediately for an already-aborted signal.
  if (signal?.aborted) {
    throw new ArtifactError("unavailable", "raw url host lookup aborted");
  }
  const lookupHostname = hostname.replace(/^\[|\]$/g, "");
  const lookupPromise = lookupImpl(lookupHostname).catch(() => {
    throw new ArtifactError("unavailable", "failed to resolve raw url host");
  });
  const answers = await awaitWithAbort(lookupPromise, signal);
  if (!answers.length) {
    throw new ArtifactError("unavailable", "raw url host resolved to no addresses");
  }
  return answers;
}

async function defaultArtifactDnsLookup(hostname: string): Promise<ArtifactDnsAnswer[]> {
  const { lookup } = await import("node:dns/promises");
  return lookup(hostname, { all: true, verbatim: true });
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(new ArtifactError("unavailable", "raw url host lookup aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new ArtifactError("unavailable", "raw url host lookup aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function startArtifactFetcherSweep(input: {
  fetcher: Pick<ArtifactFetcher, "syncDueSources">;
  intervalMs: number;
  onError?: (error: unknown) => void;
}): () => void {
  if (input.intervalMs <= 0) {
    return () => undefined;
  }
  let running = false;
  const run = async (): Promise<void> => {
    if (running) {
      return;
    }
    running = true;
    try {
      await input.fetcher.syncDueSources();
    } catch (error) {
      input.onError?.(error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void run();
  }, input.intervalMs);
  timer.unref?.();
  void run();
  return () => clearInterval(timer);
}
