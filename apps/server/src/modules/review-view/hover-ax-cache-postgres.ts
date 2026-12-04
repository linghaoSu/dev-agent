import { randomUUID } from "node:crypto";

import { Prisma, type AxHoverCacheGeneration, type PrismaClient } from "@prisma/client";

import {
  AxHoverCacheOwnerLeasedError, validAxHoverCacheSource, type AxHoverCacheCatalog, type AxHoverCacheKey,
  type AxHoverCacheLease, type AxHoverCacheSource,
} from "./hover-ax-cache.ts";
import type {
  AxHoverCachePublication, AxHoverCachePublicationInput, AxHoverCachePublicationStore, PublicationAbandonment,
} from "./hover-ax-cache-publication.ts";

const AX_HOVER_CACHE_NAME_LOCK = 147830244;

type CacheDb = Pick<PrismaClient, "axHoverCacheReader" | "axHoverCacheGeneration"> & {
  $transaction<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T>;
};
type Reader = {
  id: string;
  owner: string;
  cloneDispatchClaimed: boolean;
  generationId: string;
  generation: { fingerprint: string; atespace: string; name: string; sourceUid: string | null };
};

export function postgresAxHoverCacheCatalog(db: CacheDb, scope: { projectId: number; cacheAtespace: string }) {
  const { projectId, cacheAtespace } = scope;
  const allowed = (key: AxHoverCacheKey) => key.projectId === projectId && /^[a-f0-9]{64}$/.test(key.fingerprint);
  const validOwner = (owner: string) => /^[A-Za-z0-9_.:-]{1,128}$/.test(owner);
  const sourceFilter = (key: AxHoverCacheKey, source: AxHoverCacheSource) => ({
    projectId: key.projectId, fingerprint: key.fingerprint, atespace: source.atespace, name: source.name, sourceUid: source.uid,
  });
  const ownerFilter = (owner: string) => ({ projectId_owner: { projectId, owner } });

  async function underKey<T>(key: AxHoverCacheKey, operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const lock = JSON.stringify(["ax-hover-cache", key.projectId, key.fingerprint]);
    return db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(${lock}))`;
      return operation(tx);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  function exactReaderFilter(row: Reader) {
    return { id: row.id, projectId, owner: row.owner, generationId: row.generationId };
  }

  function releaseReader(row: Reader, cloneDispatchClaimed: boolean) {
    return db.axHoverCacheReader.deleteMany({
      where: { ...exactReaderFilter(row), cloneDispatchClaimed },
    });
  }

  function readOwner(owner: string) {
    return db.axHoverCacheReader.findUnique({ where: ownerFilter(owner), include: { generation: true } });
  }

  function leaseFrom(row: Reader): AxHoverCacheLease {
    const { generation } = row;
    if (!generation.sourceUid) throw new Error("AX hover cache reader has no verified generation UID");
    const source = { atespace: generation.atespace, name: generation.name, uid: generation.sourceUid };
    return {
      key: { projectId, fingerprint: generation.fingerprint },
      source: { atespace: source.atespace, name: source.name, tagUid: source.uid },
      async claimCloneDispatch() {
        const result = await db.axHoverCacheReader.updateMany({
          where: { ...exactReaderFilter(row), cloneDispatchClaimed: false },
          data: { cloneDispatchClaimed: true },
        });
        return result.count === 1 ? source : undefined;
      },
    };
  }

  async function acquire(key: AxHoverCacheKey, owner: string, signal?: AbortSignal, source?: AxHoverCacheSource) {
    signal?.throwIfAborted();
    if (!allowed(key) || !validOwner(owner)) return;
    const row = await underKey(key, async tx => {
      signal?.throwIfAborted();
      if (await tx.axHoverCacheReader.findUnique({ where: ownerFilter(owner), select: { id: true } })) {
        throw new AxHoverCacheOwnerLeasedError();
      }
      const where: Prisma.AxHoverCacheGenerationWhereInput = source
        ? { ...sourceFilter(key, source), phase: { in: ["READY", "SUPERSEDED"] } }
        : { projectId, fingerprint: key.fingerprint, atespace: cacheAtespace, phase: "READY" };
      const generation = await tx.axHoverCacheGeneration.findFirst({ where });
      if (!generation) return;
      const data = { projectId, owner, generationId: generation.id, cloneDispatchClaimed: false };
      const result = await tx.axHoverCacheReader.createMany({ data, skipDuplicates: true });
      // Recovery uses findByOwner. A duplicate acquire cannot expose or
      // discard a lease whose first caller may already have started a clone.
      if (result.count !== 1) throw new AxHoverCacheOwnerLeasedError();
      signal?.throwIfAborted();
      return tx.axHoverCacheReader.findUniqueOrThrow({ where: ownerFilter(owner), include: { generation: true } });
    });
    // After commit a different attempt can recover this reader. A canceled
    // request cannot tell whether that attempt has begun a remote clone.
    signal?.throwIfAborted();
    if (row) return leaseFrom(row);
  }

  const identity = ({ atespace, name, uid }: AxHoverCacheSource) => ({ atespace, name, uid });

  async function lockTagName(tx: Prisma.TransactionClient, name: string) {
    const nameKey = JSON.stringify([projectId, cacheAtespace, name]);
    await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(${AX_HOVER_CACHE_NAME_LOCK}::int, hashtext(${nameKey}))`;
  }

  function intentWhere(intent: AxHoverCachePublication) {
    return {
      id: intent.id, projectId, fingerprint: intent.key.fingerprint, atespace: cacheAtespace,
      name: intent.request.tagName, publicationOwner: intent.owner,
      publicationJson: {
        equals: { actor: identity(intent.request.actor), template: identity(intent.template), snapshotDigest: intent.request.snapshotDigest },
      },
    };
  }

  function validIntentInput(input: AxHoverCachePublicationInput) {
    return validAxHoverCacheSource(input.actor, cacheAtespace) &&
      validAxHoverCacheSource(input.template, cacheAtespace) && /^[a-f0-9]{64}$/.test(input.snapshotDigest);
  }

  const publicationOwnerFilter = (owner: string) => ({ projectId_publicationOwner: { projectId, publicationOwner: owner } });

  function publicationFrom(
    row: AxHoverCacheGeneration, owner: string,
    expected?: { key: AxHoverCacheKey; input: AxHoverCachePublicationInput },
  ): AxHoverCachePublication {
    const saved = row.publicationJson as unknown as AxHoverCachePublicationInput | null;
    const same = (a: AxHoverCacheSource, b: AxHoverCacheSource) =>
      a.atespace === b.atespace && a.name === b.name && a.uid === b.uid;
    const key = { projectId, fingerprint: row.fingerprint };
    if (!allowed(key) || row.atespace !== cacheAtespace || !saved || !validIntentInput(saved) ||
      (expected && (key.fingerprint !== expected.key.fingerprint ||
        !same(saved.actor, expected.input.actor) || !same(saved.template, expected.input.template) ||
        saved.snapshotDigest !== expected.input.snapshotDigest))) {
      throw new Error("AX hover cache publication differs from the durable owner intent");
    }
    const state = row.phase === "PUBLISHING" ? (row.publicationDispatched ? "dispatched" : "reserved")
      : ({ READY: "ready", SUPERSEDED: "superseded", RETIRING: "retiring", RETIRED: "retired", ABANDONED: "abandoned" } as const)[row.phase];
    return {
      id: row.id, key, owner, template: saved.template, tagUid: row.sourceUid, state,
      request: { actor: saved.actor, snapshotDigest: saved.snapshotDigest, tagName: row.name },
    };
  }

  const catalog = {
    async findPublicationByOwner(owner: string) {
      if (!validOwner(owner)) return;
      const row = await db.axHoverCacheGeneration.findUnique({
        where: { ...publicationOwnerFilter(owner), atespace: cacheAtespace },
      });
      if (row) return publicationFrom(row, owner);
    },

    async reservePublication(key: AxHoverCacheKey, owner: string, input: AxHoverCachePublicationInput) {
      if (!allowed(key) || !validOwner(owner) || !validIntentInput(input)) throw new Error("Invalid AX hover cache publication");
      return underKey(key, async tx => {
        const where = publicationOwnerFilter(owner);
        const existing = await tx.axHoverCacheGeneration.findUnique({ where });
        if (existing) return publicationFrom(existing, owner, { key, input });
        const { actor, template, snapshotDigest } = input;
        const name = "hover-cache-" + randomUUID();
        await lockTagName(tx, name);
        if (await tx.axHoverCacheGeneration.findFirst({
          where: { projectId, atespace: cacheAtespace, name }, select: { id: true },
        })) return;
        await tx.axHoverCacheGeneration.createMany({
          data: {
            projectId, fingerprint: key.fingerprint, atespace: cacheAtespace, name,
            phase: "PUBLISHING", publicationOwner: owner,
            publicationJson: { actor: identity(actor), template: identity(template), snapshotDigest },
          },
          skipDuplicates: true,
        });
        const row = await tx.axHoverCacheGeneration.findUnique({ where });
        if (row) return publicationFrom(row, owner, { key, input });
      });
    },

    async claimPublication(intent: AxHoverCachePublication) {
      if (!allowed(intent.key)) return false;
      return underKey(intent.key, async tx => {
        const result = await tx.axHoverCacheGeneration.updateMany({
          where: { ...intentWhere(intent), phase: "PUBLISHING", publicationDispatched: false },
          data: { publicationDispatched: true },
        });
        return result.count === 1;
      });
    },

    async publishConfirmed(intent: AxHoverCachePublication, tag: AxHoverCacheSource) {
      if (!allowed(intent.key) || !validAxHoverCacheSource(tag, cacheAtespace) || tag.name !== intent.request.tagName) return;
      return underKey(intent.key, async tx => {
        const row = await tx.axHoverCacheGeneration.findFirst({ where: intentWhere(intent) });
        if (!row || !row.publicationDispatched || row.phase === "ABANDONED") return;
        if (row.phase !== "PUBLISHING") {
          if (row.sourceUid === tag.uid) return publicationFrom(row, intent.owner);
          return;
        }
        await tx.axHoverCacheGeneration.updateMany({
          where: { projectId, fingerprint: intent.key.fingerprint, phase: "READY" }, data: { phase: "SUPERSEDED" },
        });
        const updated = await tx.axHoverCacheGeneration.update({
          where: { id: row.id }, data: { phase: "READY", sourceUid: tag.uid },
        });
        return publicationFrom(updated, intent.owner);
      });
    },

    async abandonPublication(intent: AxHoverCachePublication, proof: PublicationAbandonment) {
      const dispatched = proof.kind === "quiesced";
      const evidence = dispatched ? proof.evidenceId : proof.tagUid;
      if (!allowed(intent.key) || !validOwner(evidence)) return false;
      return underKey(intent.key, async tx => {
        const result = await tx.axHoverCacheGeneration.updateMany({
          where: { ...intentWhere(intent), phase: "PUBLISHING", publicationDispatched: dispatched },
          data: { phase: "ABANDONED", abandonmentEvidence: proof.kind + ":" + evidence },
        });
        return result.count === 1;
      });
    },

    /** Register only after the publisher has confirmed this private DATA Tag and UID. */
    async publishReady(key: AxHoverCacheKey, source: AxHoverCacheSource): Promise<boolean> {
      if (!allowed(key) || !validAxHoverCacheSource(source, cacheAtespace)) return false;
      return underKey(key, async tx => {
        const data = sourceFilter(key, source);
        await lockTagName(tx, source.name);
        if (await tx.axHoverCacheGeneration.findFirst({
          where: { projectId, atespace: cacheAtespace, name: source.name, publicationOwner: { not: null } },
          select: { id: true },
        })) return false;
        // Preserve the original unjournaled entry point. Only a confirmed,
        // claimed writer can replace the old default during retirement.
        if (await tx.axHoverCacheGeneration.findFirst({
          where: { projectId, fingerprint: key.fingerprint, phase: { in: ["PUBLISHING", "RETIRING"] } }, select: { id: true },
        })) return false;
        const inserted = await tx.axHoverCacheGeneration.createMany({ data, skipDuplicates: true });
        if (inserted.count === 1) return true;
        return !!await tx.axHoverCacheGeneration.findFirst({ where: { ...data, phase: "READY" }, select: { id: true } });
      });
    },

    acquireReady(key: AxHoverCacheKey, owner: string, signal?: AbortSignal) {
      return acquire(key, owner, signal);
    },

    /** Explicit reads of superseded generations require the original private Tag UID. */
    acquireExact(key: AxHoverCacheKey, source: AxHoverCacheSource, owner: string, signal?: AbortSignal) {
      if (!validAxHoverCacheSource(source, cacheAtespace)) return Promise.resolve(undefined);
      return acquire(key, owner, signal, source);
    },

    async findByOwner(key: AxHoverCacheKey, owner: string): Promise<AxHoverCacheLease | undefined> {
      if (!allowed(key) || !validOwner(owner)) return;
      const row = await readOwner(owner);
      if (!row) return;
      if (row.generation.atespace !== cacheAtespace || row.generation.fingerprint !== key.fingerprint) {
        throw new AxHoverCacheOwnerLeasedError();
      }
      return leaseFrom(row);
    },

    /** A trusted task owner can settle its old lease after deployment changes
     * the fingerprint. This is a cleanup handle, never supplies a new clone lease. */
    async findReaderForReconciliation(owner: string) {
      if (!validOwner(owner)) return;
      const row = await readOwner(owner);
      if (!row || row.generation.atespace !== cacheAtespace) return;
      const { key, source } = leaseFrom(row);
      const exactReader = { key, source: { atespace: source.atespace, name: source.name, uid: source.tagUid } };
      return {
        ...exactReader,
        async releaseUnstarted(): Promise<boolean> {
          // This delete and claimCloneDispatch are competing writes on the
          // same reader. A claimed dispatch stays protected across retries.
          return (await releaseReader(row, false)).count === 1;
        },
        async releaseAfterReconciliation(
          confirm: (reader: typeof exactReader) => Promise<"independent" | "deleted" | undefined>,
        ): Promise<boolean> {
          if (!row.cloneDispatchClaimed) return false;
          const settled = await confirm(exactReader);
          if (settled !== "independent" && settled !== "deleted") return false;
          return (await releaseReader(row, true)).count === 1;
        },
      };
    },

    /** Stop new readers. Remote deletion may start only when this reports ready. */
    async beginRetirement(
      key: AxHoverCacheKey, source: AxHoverCacheSource,
    ): Promise<"missing" | "waiting" | "ready"> {
      if (!allowed(key) || !validAxHoverCacheSource(source, cacheAtespace)) return "missing";
      return underKey(key, async tx => {
        const where = sourceFilter(key, source);
        await tx.axHoverCacheGeneration.updateMany({
          where: { ...where, phase: { in: ["READY", "SUPERSEDED"] } }, data: { phase: "RETIRING" },
        });
        const row = await tx.axHoverCacheGeneration.findFirst({
          where: { ...where, phase: "RETIRING" }, select: { _count: { select: { readers: true } } },
        });
        if (!row) return "missing";
        return row._count.readers ? "waiting" : "ready";
      });
    },

    /** The caller must confirm deletion or absence of the exact remote UID first. */
    async finishRetirement(key: AxHoverCacheKey, source: AxHoverCacheSource): Promise<boolean> {
      if (!allowed(key) || !validAxHoverCacheSource(source, cacheAtespace)) return false;
      return underKey(key, async tx => {
        const where = sourceFilter(key, source);
        const result = await tx.axHoverCacheGeneration.updateMany({
          where: { ...where, phase: "RETIRING", readers: { none: {} } }, data: { phase: "RETIRED" },
        });
        if (result.count === 1) return true;
        return !!await tx.axHoverCacheGeneration.findFirst({ where: { ...where, phase: "RETIRED" }, select: { id: true } });
      });
    },
  };
  return catalog satisfies AxHoverCacheCatalog & AxHoverCachePublicationStore;
}
