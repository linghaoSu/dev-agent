import { mkdir } from "node:fs/promises";

import {
  ArtifactFetcher,
  startArtifactFetcherSweep,
  validateRawUrl,
  type FetchFn,
} from "./fetcher.ts";
import {
  buildArtifactPins,
  writeCapabilitiesFile,
  type PinBuildResult,
  type PinTaskInput,
} from "./pin.ts";
import { garbageCollectArtifactBlobs } from "./gc.ts";
import { ArtifactRegistry } from "./registry.ts";
import { ArtifactBlobStore } from "./store.ts";
import {
  ArtifactError,
  type ArtifactSourceRecord,
  type ArtifactGcResult,
  type ArtifactsConfig,
  type CreateSourceInput,
} from "./types.ts";

export class ArtifactService {
  readonly registry: ArtifactRegistry;
  readonly store: ArtifactBlobStore;
  readonly fetcher: ArtifactFetcher;
  readonly config: ArtifactsConfig;
  private stopSweep?: () => Promise<void>;
  private readonly operations = new ArtifactOperationLock();
  private readonly sourceLifecycle = new ArtifactOperationLock();

  constructor(config: ArtifactsConfig, fetchImpl?: FetchFn) {
    if (!config.root) {
      throw new ArtifactError("unavailable", "ARTIFACT_ROOT is not configured");
    }
    this.config = config;
    this.registry = new ArtifactRegistry(config.root);
    this.store = new ArtifactBlobStore(config.root);
    this.fetcher = new ArtifactFetcher(this.registry, this.store, config, fetchImpl);
  }

  async init(): Promise<void> {
    await mkdir(this.config.root!, { recursive: true });
    await this.registry.ensure();
    await this.store.ensure();
    // Reclaim partial downloads left by a SIGKILL / OOM / host reboot before any
    // publish can start. Without this they are unreferenced, invisible to the
    // blob listing, and — since downloads have no size cap — unbounded on disk.
    await this.store.sweepTemporary();
  }

  startBackgroundSync(onError?: (error: unknown) => void): void {
    const previous = this.stopSweep?.() ?? Promise.resolve();
    let stopped = false;
    let pending: Promise<void> | undefined;
    const stopTimer = startArtifactFetcherSweep({
      fetcher: {
        // Acquire/release per source so a queued GC/delete can run between a
        // large number of due sources instead of waiting for the whole sweep.
        syncDueSources: () => {
          if (stopped) return Promise.resolve();
          pending = (async () => {
            try {
              await this.fetcher.syncDueSources(Date.now(), (sourceId) => this.syncSource(sourceId));
            } catch (error) {
              onError?.(error);
            }
          })().finally(() => { pending = undefined; });
          return pending;
        },
      },
      intervalMs: this.config.sweepIntervalMs,
    });
    this.stopSweep = () => {
      stopped = true;
      stopTimer();
      // A restart keeps the prior round running; shutdown must drain it too.
      return Promise.all([previous, pending]).then(() => undefined);
    };
  }

  stopBackgroundSync(): Promise<void> {
    return this.stopSweep?.() ?? Promise.resolve();
  }

  async createSource(input: CreateSourceInput): Promise<ArtifactSourceRecord> {
    return this.operations.withRead(() =>
      this.sourceLifecycle.withRead(async () => {
        validateRawUrlConfig(input.url, this.config);
        return this.registry.upsert(input);
      })
    );
  }

  async syncSource(sourceId: string): Promise<ArtifactSourceRecord> {
    return this.operations.withRead(() =>
      this.sourceLifecycle.withRead(() => this.fetcher.sync(sourceId))
    );
  }

  /**
   * Enable/disable without re-submitting the whole record. A stale console page
   * that POSTed a full upsert would otherwise write back its cached url/aliases
   * and — when the url differs — reset currentDigest as a side effect of a
   * toggle. This patches only `enabled`.
   */
  async setSourceEnabled(sourceId: string, enabled: boolean): Promise<ArtifactSourceRecord> {
    return this.operations.withRead(() =>
      this.sourceLifecycle.withRead(() => this.registry.updateSource(sourceId, { enabled }))
    );
  }

  async listSources(): Promise<ArtifactSourceRecord[]> {    return this.operations.withRead(async () => {
      const sources = await this.registry.list();
      return sources.sort(compareSources);
    });
  }

  async deleteSource(sourceId: string): Promise<ArtifactSourceRecord> {
    // Source lifecycle deletion is exclusive so an in-flight sync cannot
    // commit into a newly recreated source with the same id/url/generation
    // (ABA). It still takes a non-destructive GC lease, so a slow blob download
    // does not unnecessarily block registry deletion.
    return this.operations.withRead(() =>
      this.sourceLifecycle.withWrite(() => this.registry.delete(sourceId))
    );
  }

  async buildPins(input: PinTaskInput): Promise<PinBuildResult> {
    return this.operations.withRead(() => buildArtifactPins(this.registry, this.store, input));
  }

  /**
   * Production pin path: hold a GC read lease until the immutable capabilities
   * snapshot is on disk. Calling buildPins() and writing later would leave a
   * race in which GC can collect an older source digest between those steps.
   *
   * An empty result is written too: a task that started while every source was
   * unsynced must keep seeing nothing on a later rerun, rather than silently
   * acquiring a design that did not exist when it began.
   */
  async prepareCapabilities(
    input: PinTaskInput,
    hostDir: string | undefined,
  ): Promise<PinBuildResult> {
    return this.operations.withRead(async () => {
      const result = await buildArtifactPins(this.registry, this.store, input);
      if (!hostDir) {
        throw new ArtifactError(
          "unavailable",
          "ARTIFACT_ROOT is required to store private task capabilities",
        );
      }
      await writeCapabilitiesFile(hostDir, result.capabilities);
      return result;
    });
  }

  async garbageCollect(options: {
    dryRun: boolean;
    expectedSnapshot?: string;
    taskExists?: (taskId: string) => Promise<boolean>;
  }): Promise<ArtifactGcResult> {
    return this.operations.withWrite(() => garbageCollectArtifactBlobs({
      root: this.config.root!,
      registry: this.registry,
      store: this.store,
      dryRun: options.dryRun,
      expectedSnapshot: options.expectedSnapshot,
      taskExists: options.taskExists,
    }));
  }
}

function compareSources(a: ArtifactSourceRecord, b: ArtifactSourceRecord): number {
  return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
}

type OperationWaiter = {
  mode: "read" | "write";
  resolve: () => void;
};

/** Fair in-process coordination between sync/pin readers and destructive GC. */
class ArtifactOperationLock {
  private readers = 0;
  private writer = false;
  private readonly queue: OperationWaiter[] = [];

  async withRead<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireReadLease();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async acquireReadLease(): Promise<() => void> {
    await this.acquire("read");
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.readers -= 1;
      this.drain();
    };
  }

  async withWrite<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire("write");
    try {
      return await fn();
    } finally {
      this.writer = false;
      this.drain();
    }
  }

  private acquire(mode: OperationWaiter["mode"]): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push({ mode, resolve });
      this.drain();
    });
  }

  private drain(): void {
    if (this.writer) {
      return;
    }
    if (this.readers > 0 && this.queue[0]?.mode === "write") {
      return;
    }
    if (this.readers === 0 && this.queue[0]?.mode === "write") {
      this.writer = true;
      this.queue.shift()!.resolve();
      return;
    }
    while (this.queue[0]?.mode === "read") {
      this.readers += 1;
      this.queue.shift()!.resolve();
    }
  }
}

function validateRawUrlConfig(url: string, config: ArtifactsConfig): void {
  validateRawUrl(url, config);
}

export function tryCreateArtifactService(
  config: ArtifactsConfig | undefined,
  fetchImpl?: FetchFn,
): ArtifactService | undefined {
  if (!config?.root) {
    return undefined;
  }
  return new ArtifactService(config, fetchImpl);
}
