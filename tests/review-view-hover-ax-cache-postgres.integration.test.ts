import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AxHoverCacheOwnerLeasedError, identifyAxHoverCache, leaseAxHoverCache } from "../apps/server/src/modules/review-view/hover-ax-cache.ts";
import { abandonQuiescedAxHoverCachePublication, publishAxHoverCacheGeneration, type AxHoverCachePublicationInput } from "../apps/server/src/modules/review-view/hover-ax-cache-publication.ts";
import { CachePublicationNotSentError, type CacheGenerationPublicationState } from "../packages/runner/src/ax/substrate-cache.ts";
import { postgresAxHoverCacheCatalog } from "../apps/server/src/modules/review-view/hover-ax-cache-postgres.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const execFileAsync = promisify(execFile);

type Db = Parameters<typeof postgresAxHoverCacheCatalog>[0] & Parameters<typeof truncateAllTables>[0] & { $disconnect(): Promise<void> };

const scope = { projectId: 1001, cacheAtespace: "dev-agent-cache" };
const cacheInput = {
  projectId: scope.projectId, gitlabUrl: "https://gitlab.example", installRoot: "", lockfile: Buffer.from("pinned-lock"),
  pnpmVersion: "10.33.4", runnerImageDigest: "sha256:" + "a".repeat(64), runnerPlatform: "linux/amd64",
  registryPolicySha256: "b".repeat(64),
};
const key = identifyAxHoverCache(cacheInput)!;
const source = { atespace: scope.cacheAtespace, name: "seed-1", uid: "uid-1" };
const replacement = { ...source, name: "seed-2", uid: "uid-2" };
const leaseSource = ({ atespace, name, uid }: typeof source) => ({ atespace, name, tagUid: uid });

const producer: AxHoverCachePublicationInput = {
  actor: { atespace: scope.cacheAtespace, name: "producer", uid: "actor-uid" },
  template: { atespace: scope.cacheAtespace, name: "tool-cache-v1-" + "a".repeat(40), uid: "template-uid" },
  snapshotDigest: "c".repeat(64),
};

function sourceFor(tagName: string) {
  return { atespace: scope.cacheAtespace, name: tagName, uid: "verified-tag-uid" };
}

integration("persistent AX hover cache generations", () => {
  let url: string;
  let db: Db;
  let peer: Db;

  beforeAll(async () => {
    url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "ax_hover_catalog");
    await resetPrismaDatabase(url);
  }, 60_000);

  beforeEach(async () => {
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
    peer = new PrismaClient({ datasources: { db: { url } } });
    await truncateAllTables(db);
  });

  afterEach(async () => {
    await Promise.all([db?.$disconnect(), peer?.$disconnect()]);
  });

  it("recovers the exact reader by stable owner across connections and isolates projects", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    const foreign = postgresAxHoverCacheCatalog(peer, { projectId: 3402, cacheAtespace: "ci-agent-3402-cache" });
    expect(await catalog.publishReady({ ...key, projectId: 3402 }, source)).toBe(false);
    expect(await catalog.publishReady(key, { ...source, atespace: "untrusted" })).toBe(false);
    expect(await catalog.publishReady(key, source)).toBe(true);
    expect(await catalog.publishReady(key, source)).toBe(true);
    expect(await foreign.acquireReady(key, "task-1")).toBeUndefined();
    expect(await catalog.acquireReady({ ...key, fingerprint: "b".repeat(64) }, "task-1")).toBeUndefined();

    const lease = await catalog.acquireReady(key, "task-1");
    expect(lease).toMatchObject({ key, source: leaseSource(source) });
    await db.$disconnect();
    expect(await recovered.findByOwner(key, "task-1")).toMatchObject({ key, source: leaseSource(source) });
    expect(await recovered.findByOwner(key, "task-2")).toBeUndefined();
    expect(await foreign.findByOwner(key, "task-1")).toBeUndefined();
    await expect(recovered.acquireReady(key, "task-1")).rejects.toBeInstanceOf(AxHoverCacheOwnerLeasedError);
    const abort = new AbortController();
    abort.abort(new Error("duplicate caller canceled"));
    await expect(recovered.acquireReady(key, "task-1", abort.signal)).rejects.toThrow("duplicate caller canceled");
    expect(await recovered.findByOwner(key, "task-1")).toMatchObject({ key, source: leaseSource(source) });
    expect(await recovered.beginRetirement(key, source)).toBe("waiting");
    expect(await recovered.findByOwner(key, "task-1")).toMatchObject({ key, source: leaseSource(source) });
    expect(await recovered.acquireReady(key, "task-2")).toBeUndefined();
    await expect(recovered.findByOwner({ ...key, fingerprint: "b".repeat(64) }, "task-1"))
      .rejects.toBeInstanceOf(AxHoverCacheOwnerLeasedError);
  });

  it("does not let an old release remove a new lease or a retired UID become ready again", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const other = postgresAxHoverCacheCatalog(peer, scope);
    expect(await catalog.publishReady(key, source)).toBe(true);
    const first = await catalog.acquireReady(key, "task-1");
    expect(first).toBeDefined();
    const firstRecovery = await catalog.findReaderForReconciliation("task-1");
    expect(await firstRecovery!.releaseUnstarted()).toBe(true);
    const second = await other.acquireReady(key, "task-1");
    expect(second).toBeDefined();
    expect(await firstRecovery!.releaseUnstarted()).toBe(false);
    expect(await first!.claimCloneDispatch()).toBeUndefined();
    expect(await catalog.beginRetirement(key, source)).toBe("waiting");
    expect(await catalog.finishRetirement(key, source)).toBe(false);
    const secondRecovery = await other.findReaderForReconciliation("task-1");
    expect(await secondRecovery!.releaseUnstarted()).toBe(true);
    expect(await catalog.beginRetirement(key, source)).toBe("ready");
    expect(await other.beginRetirement(key, source)).toBe("ready");
    expect(await other.acquireReady(key, "task-2")).toBeUndefined();
    expect(await other.publishReady(key, replacement)).toBe(false);
    expect(await other.finishRetirement(key, { ...source, uid: "wrong" })).toBe(false);
    expect(await other.finishRetirement(key, source)).toBe(true);
    expect(await other.finishRetirement(key, source)).toBe(true);
    expect(await other.publishReady(key, source)).toBe(false);
    expect(await other.publishReady(key, replacement)).toBe(true);
    expect(await catalog.acquireReady(key, "task-2")).toMatchObject({ key, source: leaseSource(replacement) });
  });

  it("keeps the committed reader when another client recovers it before the first caller cancels", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const other = postgresAxHoverCacheCatalog(peer, scope);
    const controller = new AbortController();
    const reason = new Error("first caller canceled after commit");
    const owner = "task-1";
    const afterCommit: Parameters<typeof postgresAxHoverCacheCatalog>[0] = {
      axHoverCacheReader: db.axHoverCacheReader,
      axHoverCacheGeneration: db.axHoverCacheGeneration,
      async $transaction(operation, options) {
        const result = await db.$transaction(operation, options);
        expect(await other.findByOwner(key, owner)).toMatchObject({ key, source: leaseSource(source) });
        controller.abort(reason);
        return result;
      },
    };

    expect(await catalog.publishReady(key, source)).toBe(true);
    await expect(postgresAxHoverCacheCatalog(afterCommit, scope).acquireReady(key, owner, controller.signal)).rejects.toBe(reason);
    expect(await other.beginRetirement(key, source)).toBe("waiting");
    const held = await other.findByOwner(key, owner);
    expect(held?.source).toEqual(leaseSource(source));
    const heldRecovery = await other.findReaderForReconciliation(owner);
    expect(await heldRecovery!.releaseUnstarted()).toBe(true);
    expect(await catalog.beginRetirement(key, source)).toBe("ready");
  });

  it("recovers an owner recorded after the initial read even when the generation starts retiring", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const other = postgresAxHoverCacheCatalog(peer, scope);
    const owner = "task-1";
    expect(await catalog.publishReady(key, source)).toBe(true);
    let firstRead = true;
    const racingCatalog = {
      ...catalog,
      async findByOwner(cacheKey: typeof key, taskId: string) {
        const lease = await catalog.findByOwner(cacheKey, taskId);
        if (firstRead) {
          firstRead = false;
          expect(lease).toBeUndefined();
          expect(await other.acquireReady(key, owner)).toMatchObject({ key, source: leaseSource(source) });
          expect(await other.beginRetirement(key, source)).toBe("waiting");
        }
        return lease;
      },
    };
    await expect(leaseAxHoverCache(racingCatalog, cacheInput, scope.cacheAtespace, owner)).resolves.toMatchObject({ key, source: leaseSource(source) });
  });

  it("reconciles a committed old reader by owner after a runner image upgrade without mistaking it for a new cache hit", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    const upgradedInput = { ...cacheInput, runnerImageDigest: "sha256:" + "d".repeat(64) };
    const upgradedKey = identifyAxHoverCache(upgradedInput)!;
    const owner = "task-1";
    expect(await catalog.publishReady(key, source)).toBe(true);
    expect(await catalog.publishReady(upgradedKey, replacement)).toBe(true);
    const oldLease = await catalog.acquireReady(key, owner);
    expect(oldLease).toMatchObject({ key, source: leaseSource(source) });
    await db.$disconnect();

    await expect(leaseAxHoverCache(recovered, upgradedInput, scope.cacheAtespace, owner))
      .rejects.toBeInstanceOf(AxHoverCacheOwnerLeasedError);
    const previous = await recovered.findReaderForReconciliation(owner);
    expect(previous).toMatchObject({ key, source });
    expect(await postgresAxHoverCacheCatalog(peer, { ...scope, projectId: 3402 }).findReaderForReconciliation(owner))
      .toBeUndefined();
    expect(await postgresAxHoverCacheCatalog(peer, { ...scope, cacheAtespace: "other-cache" }).findReaderForReconciliation(owner))
      .toBeUndefined();
    expect(await recovered.beginRetirement(key, source)).toBe("waiting");
    expect(await previous!.releaseAfterReconciliation(async () => undefined)).toBe(false);
    expect(await recovered.beginRetirement(key, source)).toBe("waiting");

    expect(await previous!.releaseUnstarted()).toBe(true);
    expect(await recovered.beginRetirement(key, source)).toBe("ready");
    const replacementLease = await recovered.acquireReady(upgradedKey, owner);
    expect(replacementLease).toMatchObject({ key: upgradedKey, source: leaseSource(replacement) });
    expect(await previous!.releaseUnstarted()).toBe(false);
    expect(await oldLease!.claimCloneDispatch()).toBeUndefined();
    expect(await recovered.findByOwner(upgradedKey, owner)).toMatchObject({ source: leaseSource(replacement) });
  });

  it("fences a racing clone dispatch and reconciles it only after a real settlement", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    const owner = "task-dispatch";
    expect(await catalog.publishReady(key, source)).toBe(true);
    const lease = await catalog.acquireReady(key, owner);
    const recovery = await recovered.findReaderForReconciliation(owner);
    const [dispatchSource, released] = await Promise.all([
      lease!.claimCloneDispatch(), recovery!.releaseUnstarted(),
    ]);
    expect(Number(dispatchSource !== undefined) + Number(released)).toBe(1);
    if (released) {
      expect(await lease!.claimCloneDispatch()).toBeUndefined();
      expect(await recovered.findByOwner(key, owner)).toBeUndefined();
    }

    const toDispatch = released ? await recovered.acquireReady(key, owner) : lease;
    if (released) expect(await toDispatch!.claimCloneDispatch()).toEqual(source);
    const claimed = await catalog.findReaderForReconciliation(owner);
    expect(await claimed!.releaseUnstarted()).toBe(false);
    expect(await recovered.beginRetirement(key, source)).toBe("waiting");
    const restarted = await recovered.findByOwner(key, owner);
    expect(await restarted!.claimCloneDispatch()).toBeUndefined();
    expect(await claimed!.releaseAfterReconciliation(async () => undefined)).toBe(false);
    expect(await claimed!.releaseAfterReconciliation(async reader => {
      expect(reader).toEqual({ key, source });
      return "deleted";
    })).toBe(true);
    expect(await recovered.beginRetirement(key, source)).toBe("ready");
  });

  it("protects a reader created without an explicit dispatch state", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    const owner = "task-old-worker";
    expect(await catalog.publishReady(key, source)).toBe(true);
    expect(await catalog.acquireReady(key, owner)).toBeDefined();
    const { generationId } = await db.axHoverCacheReader.findUniqueOrThrow({
      where: { projectId_owner: { projectId: scope.projectId, owner } },
    });
    const before = await catalog.findReaderForReconciliation(owner);
    expect(await before!.releaseUnstarted()).toBe(true);
    await db.axHoverCacheReader.create({ data: { projectId: scope.projectId, owner, generationId } });
    const previous = await recovered.findReaderForReconciliation(owner);
    expect(await previous!.releaseUnstarted()).toBe(false);
    expect(await (await recovered.findByOwner(key, owner))!.claimCloneDispatch()).toBeUndefined();
    expect(await recovered.beginRetirement(key, source)).toBe("waiting");
  });

  it("serializes competing publication, acquisition and retirement across connections", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const other = postgresAxHoverCacheCatalog(peer, scope);
    const [originalWon, replacementWon] = await Promise.all([
      catalog.publishReady(key, source), other.publishReady(key, replacement),
    ]);
    expect(Number(originalWon) + Number(replacementWon)).toBe(1);
    const winner = originalWon ? source : replacement;
    const [lease, retiring] = await Promise.all([
      catalog.acquireReady(key, "task-1"), other.beginRetirement(key, winner),
    ]);
    expect(retiring).toBe(lease ? "waiting" : "ready");
    expect(await other.acquireReady(key, "task-2")).toBeUndefined();
    if (lease) {
      expect(lease.source).toEqual(leaseSource(winner));
      expect(await other.findByOwner(key, "task-1")).toMatchObject({ source: leaseSource(winner) });
      const recovery = await other.findReaderForReconciliation("task-1");
      expect(await recovery!.releaseUnstarted()).toBe(true);
      expect(await other.beginRetirement(key, winner)).toBe("ready");
    } else {
      expect(await catalog.findByOwner(key, "task-1")).toBeUndefined();
    }
  });

  it("resumes an unissued intent on its original owner while another writer is excluded", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    const [first, contender] = await Promise.all([
      catalog.reservePublication(key, "writer-1", producer), recovered.reservePublication(key, "writer-2", producer),
    ]);
    expect(Number(!!first) + Number(!!contender)).toBe(1);
    const saved = (first ?? contender)!;
    expect(saved.state).toBe("reserved");
    await db.$disconnect();
    const restored = await recovered.reservePublication(key, saved.owner, producer);
    expect(restored).toEqual(saved);
    await expect(recovered.reservePublication(key, saved.owner, { ...producer, snapshotDigest: "d".repeat(64) }))
      .rejects.toThrow("durable owner intent");
    expect(await recovered.reservePublication({ ...key, fingerprint: "e".repeat(64) }, "other-key", producer))
      .toMatchObject({ state: "reserved" });
  });

  it("recovers a dispatched publication using only its owner in the original scope", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const saved = (await catalog.reservePublication(key, "writer", producer))!;
    expect(await catalog.claimPublication(saved)).toBe(true);
    await db.$disconnect();

    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    expect(await recovered.findPublicationByOwner("writer")).toEqual({ ...saved, state: "dispatched" });
    const changed = { ...producer, template: { ...producer.template, uid: "new-template-uid" } };
    await expect(recovered.reservePublication(key, "writer", changed)).rejects.toThrow("durable owner intent");
    expect(await recovered.claimPublication(saved)).toBe(false);
    expect(await recovered.findPublicationByOwner("another-writer")).toBeUndefined();
    expect(await postgresAxHoverCacheCatalog(peer, { ...scope, projectId: scope.projectId + 1 })
      .findPublicationByOwner("writer")).toBeUndefined();
    expect(await postgresAxHoverCacheCatalog(peer, { ...scope, cacheAtespace: "other-cache" })
      .findPublicationByOwner("writer")).toBeUndefined();
  });

  it("atomically promotes G2 while a reader still protects the exact G1 Tag", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const peerCatalog = postgresAxHoverCacheCatalog(peer, scope);
    const first = (await catalog.reservePublication(key, "g1", producer))!;
    const g1 = { ...sourceFor(first.request.tagName), uid: "old-tag-uid" };
    expect(await catalog.claimPublication(first)).toBe(true);
    expect(await catalog.publishConfirmed(first, g1)).toMatchObject({ state: "ready", tagUid: g1.uid });
    const reader = await peerCatalog.acquireReady(key, "old-reader");
    expect(reader?.source).toEqual(leaseSource(g1));

    const second = (await catalog.reservePublication(key, "g2", producer))!;
    const g2 = sourceFor(second.request.tagName);
    expect(await catalog.publishConfirmed(second, g2)).toBeUndefined();
    expect(await catalog.claimPublication(second)).toBe(true);
    expect(await peerCatalog.claimPublication(second)).toBe(false);
    expect(await peerCatalog.publishConfirmed(second, g2)).toMatchObject({ state: "ready", tagUid: g2.uid });
    expect((await peerCatalog.acquireReady(key, "new-reader"))?.source).toEqual(leaseSource(g2));
    expect((await peerCatalog.acquireExact(key, g1, "historical-reader"))?.source).toEqual(leaseSource(g1));
    expect(await catalog.beginRetirement(key, g1)).toBe("waiting");
    expect(await catalog.acquireExact(key, g1, "late")).toBeUndefined();
    const historical = await catalog.findReaderForReconciliation("historical-reader");
    const old = await catalog.findReaderForReconciliation("old-reader");
    expect(await historical!.releaseUnstarted()).toBe(true);
    expect(await old!.releaseUnstarted()).toBe(true);
    expect(await catalog.beginRetirement(key, g1)).toBe("ready");
    expect(await catalog.finishRetirement(key, g1)).toBe(true);
    expect(await peerCatalog.reservePublication(key, "g1", producer)).toMatchObject({ state: "retired", tagUid: g1.uid });
    expect(await old!.releaseUnstarted()).toBe(false);
    expect((await peerCatalog.findByOwner(key, "new-reader"))?.source).toEqual(leaseSource(g2));
  });

  it("settles an occupied reservation only until a competing writer has claimed dispatch", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const peerCatalog = postgresAxHoverCacheCatalog(peer, scope);
    const reserved = (await catalog.reservePublication(key, "writer", producer))!;
    expect(await peerCatalog.abandonPublication(reserved, { kind: "occupied", evidenceId: "another-tag" })).toBe(true);
    expect(await catalog.claimPublication(reserved)).toBe(false);
    const replacement = (await peerCatalog.reservePublication(key, "new-writer", producer))!;
    expect(replacement.request.tagName).not.toBe(reserved.request.tagName);
    expect(await catalog.claimPublication(replacement)).toBe(true);
    expect(await peerCatalog.abandonPublication(replacement, { kind: "occupied", evidenceId: "another-tag" })).toBe(false);
    expect(await peerCatalog.reservePublication(key, "blocked-writer", producer)).toBeUndefined();
    expect(await peerCatalog.abandonPublication(replacement, { kind: "quiesced", evidenceId: "control-receipt" })).toBe(true);
    expect(await peerCatalog.reservePublication(key, "later-writer", producer)).toMatchObject({ state: "reserved" });
  });

  it("migrates older same-name Tag UIDs without losing their active reader or historical row", async () => {
    const namespace = "ax_hover_cache_legacy";
    await db.$executeRawUnsafe('CREATE SCHEMA "ax_hover_cache_legacy"');
    const legacyUrl = new URL(url);
    legacyUrl.searchParams.set("schema", namespace);
    const migration = (id: string) => fileURLToPath(new URL(
      `../apps/server/prisma/migrations/${id}/migration.sql`, import.meta.url,
    ));
    const apply = (id: string) => execFileAsync("pnpm", [
      "--filter", "@ci-agent/server", "exec", "prisma", "db", "execute",
      "--schema", "prisma/schema.prisma", "--file", migration(id),
    ], { env: { ...process.env, DATABASE_URL: legacyUrl.toString() } });
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    const legacy: Db = new PrismaClient({ datasources: { db: { url: legacyUrl.toString() } } });
    try {
      await apply("20261204000000_ax_hover_cache_catalog");
      await legacy.$executeRawUnsafe(
        'INSERT INTO "AxHoverCacheGeneration" ("id","projectId","fingerprint","atespace","name","sourceUid","phase") ' +
        "VALUES ('old-1', $1, $2, $3, 'legacy-name', 'old-uid-1', 'RETIRED'), " +
        "('old-2', $1, $2, $3, 'legacy-name', 'old-uid-2', 'READY')",
        key.projectId, key.fingerprint, scope.cacheAtespace,
      );
      await legacy.$executeRawUnsafe(
        'INSERT INTO "AxHoverCacheReader" ("id","projectId","owner","generationId") VALUES ($1,$2,$3,$4)',
        "legacy-read", key.projectId, "legacy-owner", "old-2",
      );
      await apply("20261204001000_ax_hover_cache_reader_dispatch");
      await apply("20261204001001_ax_hover_cache_publication_phase");
      await apply("20261204001002_ax_hover_cache_publication_intent");

      const catalog = postgresAxHoverCacheCatalog(legacy, scope);
      expect(await catalog.findByOwner(key, "legacy-owner")).toMatchObject({ source: { name: "legacy-name", tagUid: "old-uid-2" } });
      const protectedReader = await catalog.findReaderForReconciliation("legacy-owner");
      expect(await protectedReader!.releaseUnstarted()).toBe(false);
      expect(await legacy.$queryRawUnsafe(
        'SELECT "sourceUid" FROM "AxHoverCacheGeneration" WHERE name = $1 ORDER BY "sourceUid"', "legacy-name",
      )).toEqual([{ sourceUid: "old-uid-1" }, { sourceUid: "old-uid-2" }]);
      expect(await catalog.acquireExact(key, { ...source, name: "legacy-name", uid: "old-uid-1" }, "retired-reader")).toBeUndefined();
      expect((await catalog.reservePublication(key, "new-writer", producer))?.request.tagName).not.toBe("legacy-name");
    } finally {
      await legacy.$disconnect();
      await db.$executeRawUnsafe('DROP SCHEMA "ax_hover_cache_legacy" CASCADE');
    }
  }, 60_000);


  it("reconciles a committed remote publication without replay and switches defaults while a G1 reader is held", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    expect(await catalog.publishReady(key, source)).toBe(true);
    const firstReader = await catalog.acquireReady(key, "reader");
    const writer = await catalog.reservePublication(key, "writer", producer);
    const verifiedTag = sourceFor(writer!.request.tagName);
    const lostReply = new Error("response lost after materializing tag");
    let observed: CacheGenerationPublicationState = { status: "absent" };
    let creates = 0;
    const clientFor = (template: typeof producer.template) => ({
      templateIdentity: producer.template,
      inspectTagName: async () => undefined,
      inspectPublication: async (request: NonNullable<typeof writer>["request"]) => {
        expect(template).toEqual(producer.template);
        expect(request).toEqual(writer!.request);
        return observed;
      },
      publishGeneration: async () => {
        creates++;
        observed = { status: "published", tag: verifiedTag };
        throw lostReply;
      },
    });
    await expect(publishAxHoverCacheGeneration(catalog, key, "writer", producer, clientFor)).rejects.toBe(lostReply);
    expect(await recovered.findByOwner(key, "reader")).toMatchObject({ source: leaseSource(source) });
    await db.$disconnect();
    const newKey = { ...key, fingerprint: "f".repeat(64) };
    const replacement = { ...producer, template: { ...producer.template, uid: "new-template-uid" }, snapshotDigest: "e".repeat(64) };
    await expect(publishAxHoverCacheGeneration(recovered, newKey, "writer", replacement, template => ({
      ...clientFor(template), templateIdentity: replacement.template,
    }))).rejects.toThrow("client template differs from the durable publication intent");
    const priorDefault = await recovered.acquireReady(key, "default-before-verification");
    expect(priorDefault?.source).toEqual(leaseSource(source));
    expect((await recovered.findByOwner(key, "reader"))?.source).toEqual(leaseSource(source));
    expect(await recovered.findPublicationByOwner("writer")).toMatchObject({ state: "dispatched", tagUid: null });
    expect(await (await recovered.findReaderForReconciliation("default-before-verification"))?.releaseUnstarted()).toBe(true);
    await expect(publishAxHoverCacheGeneration(recovered, newKey, "writer", replacement, clientFor))
      .resolves.toEqual({ status: "recorded", key, generation: "ready", tagUid: verifiedTag.uid });
    expect(await recovered.acquireReady(newKey, "wrong-key")).toBeUndefined();
    expect(creates).toBe(1);
    const newReader = await recovered.acquireReady(key, "new-reader");
    expect(newReader?.source).toEqual(leaseSource(verifiedTag));
    expect((await catalog.findByOwner(key, "reader"))?.source).toEqual(leaseSource(source));
    const historical = await catalog.acquireExact(key, source, "verification-reader");
    expect(historical?.source).toEqual(leaseSource(source));
    expect(await catalog.beginRetirement(key, source)).toBe("waiting");
    expect(await catalog.acquireExact(key, source, "too-late")).toBeUndefined();

    const historicalCleanup = await catalog.findReaderForReconciliation("verification-reader");
    const oldReaderCleanup = await catalog.findReaderForReconciliation("reader");
    expect(await historicalCleanup!.releaseUnstarted()).toBe(true);
    expect(await oldReaderCleanup!.releaseUnstarted()).toBe(true);
    const renewedReader = await recovered.acquireReady(key, "reader");
    expect(renewedReader?.source).toEqual(leaseSource(verifiedTag));
    expect(await oldReaderCleanup!.releaseUnstarted()).toBe(false);
    expect(await firstReader!.claimCloneDispatch()).toBeUndefined();
    expect((await catalog.findByOwner(key, "reader"))?.source).toEqual(leaseSource(verifiedTag));
    expect(await catalog.beginRetirement(key, source)).toBe("ready");
    expect(await catalog.finishRetirement(key, source)).toBe(true);
    expect((await catalog.findByOwner(key, "new-reader"))?.source).toEqual(leaseSource(verifiedTag));
  });

  it.each(["cancel-during-claim", "source-preflight"])(
    "frees only the claimed intent when CreateTag was never sent: %s",
    async (failure) => {
      const catalog = postgresAxHoverCacheCatalog(db, scope);
      const competing = postgresAxHoverCacheCatalog(peer, scope);
      const stop = new AbortController();
      const sourceError = new CachePublicationNotSentError(new Error("source unavailable"));
      const client = {
        templateIdentity: producer.template,
        inspectTagName: async () => undefined,
        inspectPublication: vi.fn(),
        publishGeneration: vi.fn(async () => { throw sourceError; }),
      };
      const cancellation = new Error("cancelled while claiming");
      const store = {
        ...catalog,
        async claimPublication(intent: Parameters<typeof catalog.claimPublication>[0]) {
          const claimed = await catalog.claimPublication(intent);
          if (failure === "cancel-during-claim") stop.abort(cancellation);
          return claimed;
        },
      };
      await expect(publishAxHoverCacheGeneration(store, key, "writer", producer, () => client, stop.signal))
        .rejects.toBe(failure === "cancel-during-claim" ? cancellation : sourceError);
      expect(client.publishGeneration).toHaveBeenCalledTimes(failure === "cancel-during-claim" ? 0 : 1);
      expect(client.inspectPublication).not.toHaveBeenCalled();
      const prior = await catalog.findPublicationByOwner("writer");
      expect(prior?.state).toBe("abandoned");
      const replacement = await competing.reservePublication(key, "replacement", producer);
      expect(replacement?.state).toBe("reserved");
      expect(replacement!.request.tagName).not.toBe(prior!.request.tagName);
    },
  );

  it("keeps an absent dispatched intent until independent settlement, without blocking other keys", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const recovered = postgresAxHoverCacheCatalog(peer, scope);
    const reserved = (await catalog.reservePublication(key, "writer-1", producer))!;
    expect(await catalog.claimPublication(reserved)).toBe(true);
    const saved = (await recovered.reservePublication(key, "writer-1", producer))!;
    expect(saved.state).toBe("dispatched");
    let creates = 0;
    let actorRetired = false;
    let nameOccupied = false;
    const clientFor = () => ({
      templateIdentity: producer.template,
      inspectTagName: async () => nameOccupied ? "existing-tag" : undefined,
      inspectPublication: async () => {
        if (actorRetired) throw new Error("source Actor retired");
        return { status: "absent" as const };
      },
      publishGeneration: async () => {
        creates++;
        return sourceFor(saved.request.tagName);
      },
    });
    await expect(publishAxHoverCacheGeneration(recovered, key, "writer-1", producer, clientFor))
      .resolves.toEqual({ status: "unconfirmed" });
    expect(creates).toBe(0);
    expect(await catalog.reservePublication(key, "writer-2", producer)).toBeUndefined();
    expect(await catalog.reservePublication({ ...key, fingerprint: "f".repeat(64) }, "writer-3", producer)).toBeDefined();
    expect(await abandonQuiescedAxHoverCachePublication(recovered, saved, clientFor, async () => undefined)).toBe(false);
    actorRetired = true;
    nameOccupied = true;
    const settled = async () => "platform-receipt-1";
    expect(await abandonQuiescedAxHoverCachePublication(recovered, saved, clientFor, settled)).toBe(false);
    nameOccupied = false;
    await expect(abandonQuiescedAxHoverCachePublication(recovered, saved, () => ({
      ...clientFor(),
      inspectTagName: async () => { throw new Error("Tag lookup failed"); },
    }), settled)).rejects.toThrow("Tag lookup failed");
    expect(await catalog.reservePublication(key, "writer-2", producer)).toBeUndefined();
    expect(await abandonQuiescedAxHoverCachePublication(recovered, saved, clientFor, settled)).toBe(true);
    const replacement = await catalog.reservePublication(key, "writer-2", producer);
    expect(replacement?.state).toBe("reserved");
    expect(replacement!.request.tagName).not.toBe(saved.request.tagName);
  });

  it("abandons a reserved name occupied by another Tag without issuing or deleting anything", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const saved = (await catalog.reservePublication(key, "writer", producer))!;
    const clientFor = () => ({
      templateIdentity: producer.template,
      inspectTagName: async () => "foreign-tag-uid",
      inspectPublication: async () => { throw new Error("unexpected publication inspection"); },
      publishGeneration: async () => { throw new Error("unexpected mutation"); },
    });
    await expect(publishAxHoverCacheGeneration(catalog, key, "writer", producer, clientFor))
      .resolves.toEqual({ status: "abandoned" });
    expect(await catalog.reservePublication(key, "writer", producer)).toMatchObject({ state: "abandoned" });
    expect((await catalog.reservePublication(key, "replacement-writer", producer))?.request.tagName).not.toBe(saved.request.tagName);
  });

  it("keeps a dispatched writer if another client observes the name as occupied", async () => {
    const catalog = postgresAxHoverCacheCatalog(db, scope);
    const peerCatalog = postgresAxHoverCacheCatalog(peer, scope);
    const saved = (await catalog.reservePublication(key, "writer", producer))!;
    const clientFor = () => ({
      templateIdentity: producer.template,
      async inspectTagName() {
        expect(await peerCatalog.claimPublication(saved)).toBe(true);
        return "allocated-tag-uid";
      },
      inspectPublication: async () => { throw new Error("unexpected publication inspection"); },
      publishGeneration: async () => { throw new Error("unexpected duplicate mutation"); },
    });
    await expect(publishAxHoverCacheGeneration(catalog, key, "writer", producer, clientFor))
      .resolves.toEqual({ status: "unconfirmed" });
    expect(await catalog.reservePublication(key, "writer", producer)).toMatchObject({ state: "dispatched" });
    expect(await catalog.reservePublication(key, "replacement-writer", producer)).toBeUndefined();
  });

});
