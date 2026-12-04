import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { extractSketchDocumentId } from "../apps/server/src/artifacts/document-id.ts";
import {
  resolveArtifactHost,
  validateRawUrl,
} from "../apps/server/src/artifacts/fetcher.ts";
import {
  upgradeLegacyCapabilityPaths,
  writeCapabilitiesFile,
} from "../apps/server/src/artifacts/pin.ts";
import { ArtifactRegistry } from "../apps/server/src/artifacts/registry.ts";
import { ArtifactService } from "../apps/server/src/artifacts/service.ts";
import {
  ARTIFACT_BLOBS_CONTAINER_ROOT,
  type ArtifactsConfig,
} from "../apps/server/src/artifacts/types.ts";

const DOC_ID = "d9e18f58-c54d-480f-9e7e-97003dcc055a";
const SHARE_URL = `https://www.sketch.com/s/${DOC_ID}/f/6E9DB42D-0000-0000-0000-000000000001`;

// Minimal zip/PK header + body (valid enough for format check).
const FAKE_SKETCH = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("sketch-fixture-body")]);

describe("artifact document-id", () => {
  it("extracts documentId from share URL and ignores frame path", () => {
    expect(extractSketchDocumentId(SHARE_URL)).toBe(DOC_ID);
    expect(extractSketchDocumentId(DOC_ID)).toBe(DOC_ID);
    expect(extractSketchDocumentId("https://example.com/s/nope")).toBeUndefined();
  });
});

describe("artifact service", () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function createService(handler?: (
    req: { headers: Record<string, string | undefined> },
    res: {
      statusCode: number;
      setHeader(name: string, value: string): void;
      end(body?: Buffer | string): void;
    },
  ) => void) {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-artifacts-"));
    roots.push(root);

    const rawUrl = "https://files.example.test/design.sketch";
    const fetchImpl = handler
      ? async (_url: string, init: { headers?: Record<string, string> }) => {
          let statusCode = 200;
          let responseBody: Buffer | string | undefined;
          let ended = false;
          const responseHeaders = new Map<string, string>();
          const response = {
            get statusCode() {
              return statusCode;
            },
            set statusCode(value: number) {
              statusCode = value;
            },
            setHeader(name: string, value: string) {
              responseHeaders.set(name.toLowerCase(), value);
            },
            end(body?: Buffer | string) {
              responseBody = body;
              ended = true;
            },
          };
          handler({ headers: init.headers ?? {} }, response);
          if (!ended) {
            throw new Error("artifact test response did not end");
          }
          return {
            status: statusCode,
            headers: { get: (name: string) => responseHeaders.get(name.toLowerCase()) ?? null },
            body: Readable.from(responseBody === undefined ? [] : [responseBody]),
          };
        }
      : undefined;

    const service = new ArtifactService({
      root,
      connectTimeoutMs: 2000,
      syncTimeoutMs: 5000,
      allowHttp: false,
      sweepIntervalMs: 0,
    }, fetchImpl);
    await service.init();

    return {
      service,
      root,
      rawUrl,
      async close() {},
    };
  }

  it("registers source, syncs blob, and pins it into the manifest", async () => {
    let etagHits = 0;
    const ctx = await createService((_req, res) => {
      if (_req.headers["if-none-match"] === '"v1"') {
        etagHits += 1;
        res.statusCode = 304;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("etag", '"v1"');
      res.setHeader("content-length", String(FAKE_SKETCH.length));
      res.end(FAKE_SKETCH);
    });
    try {
      const source = await ctx.service.createSource({
        sourceId: "dce6",
        kind: "design-source",
        format: "sketch",
        url: ctx.rawUrl,
        aliases: [SHARE_URL, DOC_ID],
        checkMethod: "etag",
        intervalMs: 0,
        enabled: true,
      });
      expect(source.aliases).toEqual([DOC_ID]);
      expect(source.currentDigest).toBeUndefined();

      const synced = await ctx.service.syncSource("dce6");
      expect(synced.currentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(synced.lastEtag).toBe('"v1"');

      const again = await ctx.service.syncSource("dce6");
      expect(again.currentDigest).toBe(synced.currentDigest);
      expect(etagHits).toBe(1);

      // The blob is served by the read-only mount, not over HTTP: verify the
      // bytes landed at the path the manifest will advertise.
      const blobFile = path.join(
        ctx.root,
        "blobs",
        `sha256-${synced.currentDigest!.slice("sha256:".length)}.sketch`,
      );
      expect((await readFile(blobFile)).equals(FAKE_SKETCH)).toBe(true);

      // The manifest lists every enabled+synced source regardless of task text:
      // blobs are mounted read-only, so the agent picks by sourceId.
      const pins = await ctx.service.buildPins({});
      expect(pins.needsDesignSource).toBe(true);
      expect(pins.pins).toHaveLength(1);
      expect(pins.pins[0]!.pin.path).toBe(
        `${ARTIFACT_BLOBS_CONTAINER_ROOT}/sha256-${synced.currentDigest!.slice("sha256:".length)}.sketch`,
      );
      expect(pins.capabilities.artifact_workspace.root).toBe(ARTIFACT_BLOBS_CONTAINER_ROOT);

      const capPath = await writeCapabilitiesFile(ctx.root, pins.capabilities);
      const written = JSON.parse(await readFile(capPath, "utf8"));
      expect(written.artifact_workspace.version).toBe("1");
      expect(written.artifact_workspace.pins[0].sourceId).toBe("dce6");
    } finally {
      await ctx.close();
    }
  });

  it("lists every enabled source in the manifest and points each at its mounted blob", async () => {
    const ctx = await createService((_req, res) => {
      res.statusCode = 200;
      res.end(FAKE_SKETCH);
    });
    try {
      // Two sources; only the disabled one must be withheld. The task text is
      // irrelevant — the agent picks by sourceId from the manifest.
      const docId = (n: number) => `d9e18f58-c54d-480f-9e7e-9700${String(n).padStart(8, "0")}`;
      for (const [sourceId, path_, alias] of [
        ["design-a", "a.sketch", docId(1)],
        ["design-b", "b.sketch", docId(2)],
      ] as const) {
        await ctx.service.createSource({
          sourceId,
          kind: "design-source",
          format: "sketch",
          url: `https://files.example.test/${path_}`,
          aliases: [alias],
          checkMethod: "hash",
          intervalMs: 0,
          enabled: true,
        });
        await ctx.service.syncSource(sourceId);
      }
      await ctx.service.createSource({
        sourceId: "design-off",
        kind: "design-source",
        format: "sketch",
        url: "https://files.example.test/c.sketch",
        aliases: [docId(3)],
        checkMethod: "hash",
        intervalMs: 0,
        enabled: true,
      });
      await ctx.service.syncSource("design-off");
      await ctx.service.setSourceEnabled("design-off", false);

      const result = await ctx.service.buildPins({});
      expect(result.pins.map((pin) => pin.sourceId)).toEqual(["design-a", "design-b"]);
      for (const pin of result.pins) {
        // The manifest path must resolve inside the read-only blob mount, and
        // its basename must be the on-disk blob file the store actually wrote.
        expect(pin.pin.path.startsWith(`${ARTIFACT_BLOBS_CONTAINER_ROOT}/`)).toBe(true);
        const hostPath = path.join(ctx.root, "blobs", pin.pin.path.split("/").pop()!);
        expect((await readFile(hostPath)).equals(FAKE_SKETCH)).toBe(true);
      }
    } finally {
      await ctx.close();
    }
  });

  it("persists an empty snapshot so a task started before any sync stays empty", async () => {
    const ctx = await createService((_req, res) => {
      res.statusCode = 200;
      res.end(FAKE_SKETCH);
    });
    try {
      await ctx.service.createSource({
        sourceId: "design-a",
        kind: "design-source",
        format: "sketch",
        url: "https://files.example.test/a.sketch",
        aliases: [DOC_ID],
        checkMethod: "hash",
        intervalMs: 0,
        enabled: true,
      });

      // Task starts inside the sync window: nothing is usable yet.
      const capabilityDir = path.join(ctx.root, "private-task-caps", "early-task");
      const first = await ctx.service.prepareCapabilities({}, capabilityDir);
      expect(first.needsDesignSource).toBe(false);
      const written = JSON.parse(
        await readFile(path.join(capabilityDir, "agent-capabilities.json"), "utf8"),
      );
      expect(written.artifact_workspace.pins).toEqual([]);

      // The source lands afterwards; the persisted snapshot must not change,
      // otherwise a rerun would acquire a design that did not exist at start.
      await ctx.service.syncSource("design-a");
      const reread = JSON.parse(
        await readFile(path.join(capabilityDir, "agent-capabilities.json"), "utf8"),
      );
      expect(reread.artifact_workspace.pins).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it("rewrites pre-mount snapshots to mounted paths without changing digests", () => {
    const hash = `sha256:${"a".repeat(64)}`;
    const legacy = {
      artifact_workspace: {
        version: "1" as const,
        root: "",
        pins: [{
          kind: "design-source",
          format: "sketch",
          sourceId: "design-a",
          stale: false,
          pin: { hash, path: "", downloadPath: `/api/artifacts/v1/blobs/sha256-${"a".repeat(64)}` },
        }],
      },
    };
    const upgraded = upgradeLegacyCapabilityPaths(legacy);
    expect(upgraded).toBeDefined();
    expect(upgraded!.artifact_workspace.root).toBe(ARTIFACT_BLOBS_CONTAINER_ROOT);
    // The pinned digest is what must survive a cross-version rerun untouched.
    expect(upgraded!.artifact_workspace.pins[0]!.pin.hash).toBe(hash);
    expect(upgraded!.artifact_workspace.pins[0]!.pin.path).toBe(
      `${ARTIFACT_BLOBS_CONTAINER_ROOT}/sha256-${"a".repeat(64)}.sketch`,
    );
    // Already-current snapshots are left alone so reuse does not rewrite on every run.
    expect(upgradeLegacyCapabilityPaths(upgraded!)).toBeUndefined();
  });

  it("rejects a duplicate alias and skips sources that are not yet usable", async () => {
    const ctx = await createService();
    try {
      await ctx.service.createSource({
        sourceId: "dce6",
        kind: "design-source",
        format: "sketch",
        url: "https://files.example.test/a.sketch",
        aliases: [DOC_ID],
        checkMethod: "hash",
        intervalMs: 0,
        enabled: true,
      });

      await expect(
        ctx.service.createSource({
          sourceId: "other",
          kind: "design-source",
          format: "sketch",
          url: "https://files.example.test/b.sketch",
          aliases: [DOC_ID],
          checkMethod: "hash",
          intervalMs: 0,
          enabled: true,
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Registered but never synced → skipped rather than fatal, so one broken
      // source cannot block every task from seeing the others.
      const empty = await ctx.service.buildPins({});
      expect(empty.needsDesignSource).toBe(false);
      expect(empty.pins).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it("accepts arbitrary HTTPS hosts without a hostname allowlist", async () => {
    const ctx = await createService();
    try {
      await expect(
        ctx.service.createSource({
          sourceId: "bad",
          kind: "design-source",
          format: "sketch",
          url: "https://partner-cdn.example/x.sketch",
          aliases: [DOC_ID],
          checkMethod: "hash",
          intervalMs: 0,
          enabled: true,
        }),
      ).resolves.toMatchObject({ sourceId: "bad" });
    } finally {
      await ctx.close();
    }
  });

  it("clears currentDigest when raw url changes", async () => {
    const ctx = await createService((_req, res) => {
      res.statusCode = 200;
      res.end(FAKE_SKETCH);
    });
    try {
      await ctx.service.createSource({
        sourceId: "dce6",
        kind: "design-source",
        format: "sketch",
        url: ctx.rawUrl,
        aliases: [DOC_ID],
        checkMethod: "hash",
        intervalMs: 0,
        enabled: true,
      });
      const synced = await ctx.service.syncSource("dce6");
      expect(synced.currentDigest).toBeTruthy();
      const updated = await ctx.service.createSource({
        sourceId: "dce6",
        kind: "design-source",
        format: "sketch",
        url: `${ctx.rawUrl}?v=2`,
        aliases: [DOC_ID],
        checkMethod: "hash",
        intervalMs: 0,
        enabled: true,
      });
      expect(updated.currentDigest).toBeUndefined();
      expect(updated.lastCheckedAt).toBeUndefined();
    } finally {
      await ctx.close();
    }
  });

  it("allows arbitrary HTTPS without hostname configuration", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-artifacts-"));
    roots.push(root);
    const service = new ArtifactService({
      root,
      connectTimeoutMs: 1000,
      syncTimeoutMs: 1000,
      allowHttp: false,
      sweepIntervalMs: 0,
    });
    await service.init();
    await expect(service.createSource({
      sourceId: "x",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/a.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    })).resolves.toMatchObject({ sourceId: "x" });
  });

  it("re-downloads on 304 when the local blob is missing", async () => {
    let requests = 0;
    const ctx = await createService((_req, res) => {
      requests += 1;
      if (requests === 1) {
        res.statusCode = 200;
        res.setHeader("etag", '"v1"');
        res.end(FAKE_SKETCH);
        return;
      }
      if (_req.headers["if-none-match"] === '"v1"') {
        res.statusCode = 304;
        res.end();
        return;
      }
      // Full re-download without If-None-Match
      res.statusCode = 200;
      res.setHeader("etag", '"v1"');
      res.end(FAKE_SKETCH);
    });
    try {
      await ctx.service.createSource({
        sourceId: "dce6",
        kind: "design-source",
        format: "sketch",
        url: ctx.rawUrl,
        aliases: [DOC_ID],
        checkMethod: "etag",
        intervalMs: 0,
        enabled: true,
      });
      const synced = await ctx.service.syncSource("dce6");
      expect(synced.currentDigest).toBeTruthy();
      // Simulate blob loss while registry still has digest+etag
      const { unlink } = await import("node:fs/promises");
      await unlink(ctx.service.store.blobPath(synced.currentDigest!));
      expect(await ctx.service.store.has(synced.currentDigest!)).toBe(false);

      const healed = await ctx.service.syncSource("dce6");
      expect(healed.currentDigest).toBe(synced.currentDigest);
      expect(await ctx.service.store.has(healed.currentDigest!)).toBe(true);
      expect(requests).toBeGreaterThanOrEqual(3); // first sync + 304 + full re-get
    } finally {
      await ctx.close();
    }
  });

  it("streams and hashes downloads without a Content-Length or byte-count limit", async () => {
    const body = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(2 * 1024 * 1024),
    ]);
    const ctx = await createService((_req, res) => {
      // This declaration exceeded the removed 512 MiB default without
      // allocating a correspondingly large test buffer.
      res.setHeader("content-length", String(512 * 1024 * 1024 + 1));
      res.end(body);
    });
    try {
      await ctx.service.createSource({
        sourceId: "unbounded",
        kind: "design-source",
        format: "sketch",
        url: ctx.rawUrl,
        aliases: [DOC_ID],
        checkMethod: "hash",
        intervalMs: 0,
        enabled: true,
      });
      const synced = await ctx.service.syncSource("unbounded");
      expect(synced.currentDigest).toBeTruthy();
      await expect(ctx.service.store.size(synced.currentDigest!)).resolves.toBe(body.length);
    } finally {
      await ctx.close();
    }
  });

  it("discards sync result when URL changes mid-flight", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-artifacts-"));
    roots.push(root);
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    // Resolved the moment the fetch implementation is entered. A fixed sleep
    // would race: under load the sync may not have reached fetch yet.
    let fetchStarted!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let fetchUrl = "";
    const service = new ArtifactService(
      {
        root,
        connectTimeoutMs: 2000,
        syncTimeoutMs: 10_000,
        allowHttp: true,
        sweepIntervalMs: 0,
      },
      async (url) => {
        fetchUrl = url;
        fetchStarted();
        await fetchGate;
        const { Readable } = await import("node:stream");
        return {
          status: 200,
          headers: { get: () => null },
          body: Readable.from([FAKE_SKETCH]),
        };
      },
    );
    await service.init();
    await service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/old.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    const syncPromise = service.syncSource("dce6");
    // Wait until fetch has actually started, then reconfigure URL
    await fetchEntered;
    expect(fetchUrl).toContain("old.sketch");
    await service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/new.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    releaseFetch();
    await expect(syncPromise).rejects.toMatchObject({ code: "conflict" });
    const after = await service.registry.get("dce6");
    expect(after?.url).toContain("new.sketch");
    expect(after?.currentDigest).toBeUndefined();
  });

  it("passes connectTimeoutMs into the fetch implementation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-artifacts-"));
    roots.push(root);
    let seenTimeout: number | undefined;
    const service = new ArtifactService(
      {
        root,
        connectTimeoutMs: 1234,
        syncTimeoutMs: 5000,
        allowHttp: true,
        sweepIntervalMs: 0,
      },
      async (_url, init) => {
        seenTimeout = init.connectTimeoutMs;
        const { Readable } = await import("node:stream");
        return {
          status: 200,
          headers: { get: () => null },
          body: Readable.from([FAKE_SKETCH]),
        };
      },
    );
    await service.init();
    await service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/a.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    await service.syncSource("dce6");
    expect(seenTimeout).toBe(1234);
  });

  it("lists sources deterministically, deletes only registry records, and collects unreferenced blobs", async () => {
    const ctx = await createService();
    const secondDocumentId = "a1111111-b222-c333-d444-e55555555555";
    const current = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("current")]),
    );
    const taskPinned = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("task-pinned")]),
    );

    await ctx.service.createSource({
      sourceId: "zeta",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/zeta.sketch",
      aliases: [secondDocumentId],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    await ctx.service.registry.updateSource("zeta", { currentDigest: taskPinned.digest });
    await ctx.service.createSource({
      sourceId: "alpha",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/alpha.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      // Disabled source pointers are still roots: re-enabling must not point at
      // a blob GC removed behind the registry's back.
      enabled: false,
    });
    await ctx.service.registry.updateSource("alpha", { currentDigest: current.digest });

    await expect(ctx.service.listSources()).resolves.toMatchObject([
      { sourceId: "alpha" },
      { sourceId: "zeta" },
    ]);
    await expect(ctx.service.deleteSource("zeta")).resolves.toMatchObject({ sourceId: "zeta" });
    await expect(ctx.service.store.has(taskPinned.digest)).resolves.toBe(true);

    const capabilityDir = path.join(ctx.root, "private-task-caps", "live-task");
    await writeCapabilitiesFile(capabilityDir, {
      artifact_workspace: {
        version: "1",
        root: "",
        // GC preserves every capability pin, not only Sketch/design pins.
        pins: [{
          kind: "future-resource",
          format: "binary",
          sourceId: "deleted-source",
          pin: { hash: taskPinned.digest, path: "" },
          stale: false,
        }],
      },
    });

    const retainedPreview = await ctx.service.garbageCollect({
      dryRun: true,
      taskExists: async (taskId) => taskId === "live-task",
    });
    const retained = await ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: retainedPreview.snapshotHash,
      taskExists: async (taskId) => taskId === "live-task",
    });
    expect(retained).toMatchObject({
      scanned: { count: 2 },
      retained: { count: 2 },
      orphaned: { count: 0 },
      deleted: { count: 0 },
      capabilities: { retained: { count: 1 }, orphaned: { count: 0 } },
    });

    const preview = await ctx.service.garbageCollect({
      dryRun: true,
      taskExists: async () => false,
    });
    expect(preview).toMatchObject({
      dryRun: true,
      retained: { count: 1, bytes: current.size },
      orphaned: { count: 1, bytes: taskPinned.size },
      deleted: { count: 0, bytes: 0 },
      capabilities: {
        orphaned: { count: 1 },
        deleted: { count: 0, bytes: 0 },
      },
    });
    await expect(ctx.service.store.has(taskPinned.digest)).resolves.toBe(true);
    await expect(readFile(path.join(capabilityDir, "agent-capabilities.json"), "utf8"))
      .resolves.toContain(taskPinned.digest);

    const executed = await ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: preview.snapshotHash,
      taskExists: async () => false,
    });
    expect(executed).toMatchObject({
      deleted: { count: 1, bytes: taskPinned.size },
      failed: { count: 0, bytes: 0 },
      capabilities: { deleted: { count: 1 }, failed: { count: 0, bytes: 0 } },
      failures: [],
    });
    await expect(ctx.service.store.has(current.digest)).resolves.toBe(true);
    await expect(ctx.service.store.has(taskPinned.digest)).resolves.toBe(false);
    await expect(readFile(path.join(capabilityDir, "agent-capabilities.json"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed before deleting anything when a retained task capability is malformed", async () => {
    const ctx = await createService();
    const orphan = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("orphan")]),
    );
    const capabilityDir = path.join(ctx.root, "private-task-caps", "live-task");
    await mkdir(capabilityDir, { recursive: true });
    await writeFile(path.join(capabilityDir, "agent-capabilities.json"), "{not-json", "utf8");

    await expect(ctx.service.garbageCollect({
      dryRun: false,
      taskExists: async () => true,
    })).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("capabilities are unreadable"),
    });
    await expect(ctx.service.store.has(orphan.digest)).resolves.toBe(true);
  });

  it("rejects execute when GC candidates changed after dry-run", async () => {
    const ctx = await createService();
    const first = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("previewed")]),
    );
    const preview = await ctx.service.garbageCollect({ dryRun: true });
    const second = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("added-later")]),
    );

    await expect(ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: preview.snapshotHash,
    })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("candidates changed"),
    });
    await expect(ctx.service.store.has(first.digest)).resolves.toBe(true);
    await expect(ctx.service.store.has(second.digest)).resolves.toBe(true);
  });

  it("treats a retained task's empty capabilities directory as no pins", async () => {
    const ctx = await createService();
    const orphan = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("empty-cap-task")]),
    );
    await mkdir(path.join(ctx.root, "private-task-caps", "non-design-task"), { recursive: true });

    const preview = await ctx.service.garbageCollect({
      dryRun: true,
      taskExists: async (taskId) => taskId === "non-design-task",
    });
    const result = await ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: preview.snapshotHash,
      taskExists: async (taskId) => taskId === "non-design-task",
    });
    expect(result).toMatchObject({
      deleted: { count: 1, bytes: orphan.size },
      capabilities: { retained: { count: 1 }, failed: { count: 0 } },
    });
  });

  it("reports per-item GC deletion failures and continues other candidates", async () => {
    const ctx = await createService();
    const first = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("first-orphan")]),
    );
    const second = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("second-orphan")]),
    );
    const realDelete = ctx.service.store.delete.bind(ctx.service.store);
    vi.spyOn(ctx.service.store, "delete")
      .mockRejectedValueOnce(new Error("disk busy"))
      .mockImplementation(realDelete);

    const preview = await ctx.service.garbageCollect({ dryRun: true });
    const result = await ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: preview.snapshotHash,
    });
    expect(result).toMatchObject({
      orphaned: { count: 2 },
      deleted: { count: 1 },
      failed: { count: 1 },
      failures: [{ kind: "blob", message: "disk busy" }],
    });
    const survivors = await Promise.all([
      ctx.service.store.has(first.digest),
      ctx.service.store.has(second.digest),
    ]);
    expect(survivors.filter(Boolean)).toHaveLength(1);
  });

  it("keeps GC behind buildPins through the capabilities atomic write", async () => {
    const ctx = await createService();
    const oldBlob = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("old-pin")]),
    );
    const newBlob = await ctx.service.store.publishFromBuffer(
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("new-current")]),
    );
    await ctx.service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: ctx.rawUrl,
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    await ctx.service.registry.updateSource("dce6", { currentDigest: oldBlob.digest });

    let reachedHas!: () => void;
    const hasStarted = new Promise<void>((resolve) => {
      reachedHas = resolve;
    });
    let releaseHas!: () => void;
    const hasGate = new Promise<void>((resolve) => {
      releaseHas = resolve;
    });
    const realHas = ctx.service.store.has.bind(ctx.service.store);
    vi.spyOn(ctx.service.store, "has").mockImplementationOnce(async (digest) => {
      reachedHas();
      await hasGate;
      return realHas(digest);
    });

    const capabilityDir = path.join(ctx.root, "private-task-caps", "live-task");
    const preparing = ctx.service.prepareCapabilities({}, capabilityDir);
    await hasStarted;
    // Simulate sync advancing currentDigest after buildPins captured the old
    // source snapshot but before its capabilities file is written.
    await ctx.service.registry.updateSource("dce6", { currentDigest: newBlob.digest });

    let gcSettled = false;
    const gc = ctx.service.garbageCollect({
      dryRun: true,
      taskExists: async () => true,
    }).finally(() => {
      gcSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gcSettled).toBe(false);

    releaseHas();
    await preparing;
    const result = await gc;
    expect(result.retained.count).toBe(2);
    await expect(ctx.service.store.has(oldBlob.digest)).resolves.toBe(true);
    await expect(ctx.service.store.has(newBlob.digest)).resolves.toBe(true);
  });

  it("waits for in-flight sync before delete so same-id recreation cannot receive a stale commit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-artifacts-delete-sync-"));
    roots.push(root);
    let fetchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const service = new ArtifactService({
      root,
      connectTimeoutMs: 1000,
      syncTimeoutMs: 5000,
      allowHttp: false,
      sweepIntervalMs: 0,
    }, async () => {
      fetchStarted();
      await fetchGate;
      return {
        status: 200,
        headers: { get: () => null },
        body: Readable.from([FAKE_SKETCH]),
      };
    });
    await service.init();
    const input = {
      sourceId: "dce6",
      kind: "design-source" as const,
      format: "sketch" as const,
      url: "https://files.example.test/same.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash" as const,
      intervalMs: 0,
      enabled: true,
    };
    await service.createSource(input);
    const syncing = service.syncSource("dce6");
    await started;

    let deleteSettled = false;
    const deleting = service.deleteSource("dce6").finally(() => {
      deleteSettled = true;
    });
    const recreating = deleting.then(() => service.createSource(input));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deleteSettled).toBe(false);

    releaseFetch();
    await syncing;
    await recreating;
    const recreated = await service.registry.get("dce6");
    expect(recreated).toMatchObject({
      sourceId: "dce6",
      generation: 0,
    });
    expect(recreated?.currentDigest).toBeUndefined();
  });

  it("reclaims interrupted-download temp files at init and through GC", async () => {
    const ctx = await createService();
    const tmpName = `.tmp-${process.pid}-abandoned`;
    const tmpPath = path.join(ctx.service.store.blobsDir, tmpName);
    await writeFile(tmpPath, Buffer.alloc(4096, 7));

    // A leftover partial is invisible to the content-addressed blob listing, so
    // without explicit handling it can never be reclaimed.
    await expect(ctx.service.store.list()).resolves.toEqual([]);
    await expect(ctx.service.store.listTemporary()).resolves.toMatchObject([
      { name: tmpName, size: 4096 },
    ]);

    const preview = await ctx.service.garbageCollect({ dryRun: true, taskExists: async () => true });
    expect(preview.temporary).toMatchObject({
      scanned: { count: 1, bytes: 4096 },
      orphaned: { count: 1, bytes: 4096 },
      deleted: { count: 0 },
    });

    const executed = await ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: preview.snapshotHash,
      taskExists: async () => true,
    });
    expect(executed.temporary).toMatchObject({ deleted: { count: 1, bytes: 4096 }, failed: { count: 0 } });
    await expect(ctx.service.store.listTemporary()).resolves.toEqual([]);

    // A newly interrupted download changes the GC candidate set, so a stale
    // snapshot is rejected instead of silently widening the confirmed deletion.
    const secondTmpPath = path.join(ctx.service.store.blobsDir, `.tmp-${process.pid}-abandoned-2`);
    await writeFile(secondTmpPath, Buffer.alloc(16, 1));
    await expect(ctx.service.garbageCollect({
      dryRun: false,
      expectedSnapshot: executed.snapshotHash,
      taskExists: async () => true,
    })).rejects.toThrow(/candidates changed/);

    // Restarting the service sweeps whatever a SIGKILL left behind.
    await ctx.service.init();
    await expect(ctx.service.store.listTemporary()).resolves.toEqual([]);
  });

  it("clears a stale ETag when a 200 response carries none", async () => {
    let phase = 0;
    const bodies = [
      FAKE_SKETCH,
      Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("second-version")]),
    ];
    const ctx = await createService((req, res) => {
      if (phase === 0) {
        res.statusCode = 200;
        res.setHeader("etag", '"v1"');
        res.end(bodies[0]);
        return;
      }
      if (phase === 1) {
        // Upstream serves new content but omits the validator.
        res.statusCode = 200;
        res.end(bodies[1]);
        return;
      }
      // Upstream is back on the original content/validator. If we still held
      // "v1" we would send If-None-Match and get a 304, freezing the registry
      // on the second version forever.
      if (req.headers["if-none-match"] === '"v1"') {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("etag", '"v1"');
      res.end(bodies[0]);
    });

    await ctx.service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: ctx.rawUrl,
      aliases: [DOC_ID],
      checkMethod: "etag",
      intervalMs: 0,
      enabled: true,
    });

    const first = await ctx.service.syncSource("dce6");
    expect(first.lastEtag).toBe('"v1"');

    phase = 1;
    const second = await ctx.service.syncSource("dce6");
    expect(second.lastEtag).toBeUndefined();
    expect(second.currentDigest).not.toBe(first.currentDigest);

    phase = 2;
    const third = await ctx.service.syncSource("dce6");
    expect(third.currentDigest).toBe(first.currentDigest);
    expect(third.lastEtag).toBe('"v1"');
  });

  it("toggles enabled without rewriting the rest of a stale source record", async () => {
    const ctx = await createService();
    await ctx.service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: ctx.rawUrl,
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    const blob = await ctx.service.store.publishFromBuffer(FAKE_SKETCH);
    await ctx.service.registry.updateSource("dce6", { currentDigest: blob.digest });

    // Another manager repoints the source while a console page holds the old copy.
    await ctx.service.createSource({
      sourceId: "dce6",
      kind: "design-source",
      format: "sketch",
      url: "https://files.example.test/moved.sketch",
      aliases: [DOC_ID],
      checkMethod: "hash",
      intervalMs: 0,
      enabled: true,
    });
    const repointed = await ctx.service.registry.get("dce6");
    await ctx.service.registry.updateSource("dce6", { currentDigest: blob.digest });

    const disabled = await ctx.service.setSourceEnabled("dce6", false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.url).toBe("https://files.example.test/moved.sketch");
    expect(disabled.currentDigest).toBe(blob.digest);
    expect(disabled.generation).toBe(repointed?.generation);
  });
});

describe("artifact URL and DNS handling", () => {
  const config: ArtifactsConfig = {
    root: "/unused",
    connectTimeoutMs: 1000,
    syncTimeoutMs: 1000,
    allowHttp: false,
    sweepIntervalMs: 0,
  };

  it("accepts arbitrary HTTPS targets but keeps HTTP explicitly opt-in", () => {
    expect(validateRawUrl("https://first.example/design.sketch", config).hostname).toBe("first.example");
    expect(validateRawUrl("https://second.partner.test:8443/design.sketch", config).hostname).toBe("second.partner.test");
    expect(() => validateRawUrl("http://first.example/design.sketch", config)).toThrow(
      "raw url must use https unless ARTIFACT_ALLOW_HTTP=1",
    );
    expect(validateRawUrl("http://first.example/design.sketch", {
      ...config,
      allowHttp: true,
    }).protocol).toBe("http:");
  });

  it("accepts loopback, private, link-local, metadata, and NAT64 URL targets", () => {
    for (const url of [
      "https://localhost/design.sketch",
      "https://127.0.0.1/design.sketch",
      "https://10.0.0.1/design.sketch",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1",
      "https://[::1]/design.sketch",
      "https://[fd12::1]/design.sketch",
      "https://[fec0::1]/design.sketch",
      "https://[64:ff9b::a9fe:a9fe]/latest/meta-data",
    ]) {
      expect(validateRawUrl(url, config).protocol, url).toBe("https:");
    }
  });

  it("accepts every DNS answer including private, loopback, metadata, and NAT64", async () => {
    const answers = [
      { address: "127.0.0.1", family: 4 },
      { address: "10.0.0.10", family: 4 },
      { address: "169.254.169.254", family: 4 },
      { address: "::1", family: 6 },
      { address: "fd12::1", family: 6 },
      { address: "64:ff9b::a9fe:a9fe", family: 6 },
    ];
    await expect(resolveArtifactHost(
      "metadata.google.internal",
      undefined,
      async () => answers,
    )).resolves.toEqual(answers);
  });

  it("removes IPv6 URL brackets before DNS lookup without restricting the result", async () => {
    let lookedUp = "";
    await expect(resolveArtifactHost("[::1]", undefined, async (hostname) => {
      lookedUp = hostname;
      return [{ address: "::1", family: 6 }];
    })).resolves.toEqual([{ address: "::1", family: 6 }]);
    expect(lookedUp).toBe("::1");
  });

  it("does not start a DNS lookup when the sync signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let lookupCalls = 0;

    await expect(resolveArtifactHost(
      "cdn.example.test",
      controller.signal,
      async () => {
        lookupCalls += 1;
        throw new Error("DNS lookup should not start");
      },
    )).rejects.toMatchObject({
      code: "unavailable",
      message: "raw url host lookup aborted",
    });
    expect(lookupCalls).toBe(0);
  });

  it("stops awaiting a delayed DNS lookup when the sync signal aborts", async () => {
    const controller = new AbortController();
    let lookupSettled = false;
    let releaseLookup!: () => void;
    const lookup = () => new Promise<Array<{ address: string; family: number }>>((resolve) => {
      releaseLookup = () => {
        lookupSettled = true;
        resolve([{ address: "8.8.8.8", family: 4 }]);
      };
    });

    const pending = resolveArtifactHost("cdn.example.test", controller.signal, lookup);
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "unavailable",
      message: "raw url host lookup aborted",
    });
    expect(lookupSettled).toBe(false);
    releaseLookup();
  });

});

describe("artifact registry initialization", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("does not replace registry.json when the existing file cannot be read", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-registry-read-error-"));
    roots.push(root);
    const registryPath = path.join(root, "registry.json");
    await writeFile(registryPath, "existing-registry", "utf8");
    const readError = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const registry = new ArtifactRegistry(root, async () => {
      throw readError;
    });

    await expect(registry.ensure()).rejects.toBe(readError);
    await expect(readFile(registryPath, "utf8")).resolves.toBe("existing-registry");
  });
});
