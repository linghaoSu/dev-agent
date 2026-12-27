import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { SubstrateMetadata, SubstrateTag } from "@ci-agent/runner/src/substrate/control.ts";
import { prewarmLedgerRows } from "./view-prewarm-receipt.ts";

export interface HoverCacheScope {
  projectId: number;
  projectPath: string;
  /** Ordinary hover receipts belong to one source review. Browser stores have their own lookup rules. */
  reviewTaskId?: string;
  baseSha: string;
  startSha: string;
  headSha: string;
  dependencyDigest: string;
  imageDigest: string;
  preparerDigest: string;
  networkDigest: string;
  language: "go" | "vue";
}

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const name = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function hoverPreparedCacheKey(scope: HoverCacheScope): string {
  const { projectId, projectPath, baseSha, startSha, headSha, dependencyDigest, imageDigest, preparerDigest, networkDigest, language } = scope;
  if (!Number.isSafeInteger(projectId) || projectId <= 0 || !projectPath || projectPath.length > 2048
    || ![baseSha, startSha, headSha].every(value => sha.test(value))
    || ![dependencyDigest, imageDigest, preparerDigest, networkDigest].every(value => digest.test(value))
    || (language !== "go" && language !== "vue")) {
    throw new Error("Invalid native dependency cache identity");
  }
  return createHash("sha256").update(JSON.stringify([
    projectId, projectPath, baseSha, startSha, headSha, dependencyDigest, imageDigest, preparerDigest, networkDigest, language,
    ...(scope.reviewTaskId ? [scope.reviewTaskId] : []),
  ])).digest("hex");
}

export interface HoverCachePublishIntent {
  key: string;
  atespace: string;
  sourceRunId: string;
  sourceActorUid: string;
  sourceActorName: string;
  templateUid: string;
  expiresAt: Date;
}

type Db = Pick<PrismaClient, "$transaction" | "substrateHoverCache">;
type CacheDb = Pick<PrismaClient, "substrateHoverCache">;
interface CachePublicationClaim {
  taskId: string;
  runOwner: string;
  runId: string;
  scope: HoverCacheScope;
}

export class SubstrateHoverPreparedCache {
  constructor(private readonly db: Db) {}

  async reserve(intent: HoverCachePublishIntent) {
    const { key, atespace, sourceRunId, sourceActorUid, sourceActorName, templateUid, expiresAt } = intent;
    if (!digest.test(key) || !name.test(atespace) || !uuid.test(sourceActorUid) || !uuid.test(templateUid)
      || !sourceRunId || !name.test(sourceActorName) || !Number.isFinite(expiresAt.valueOf())) {
      throw new Error("Invalid native dependency cache reservation");
    }
    const tagName = `ci-hc-${createHash("sha256").update(JSON.stringify([key, sourceRunId])).digest("hex").slice(0, 40)}`;
    const data = { ...intent, tagName };
    let row = await this.db.substrateHoverCache.upsert({ where: { key }, create: data, update: {} });
    if (row.state === "retired" && row.sourceRunId !== sourceRunId) {
      const [renewed] = await this.db.substrateHoverCache.updateManyAndReturn({
        where: { key, state: "retired", tagUid: row.tagUid },
        data: { ...data, state: "preparing", tagUid: null, tagVersion: null },
      });
      if (renewed) row = renewed;
    }
    if (row.sourceRunId !== sourceRunId || row.atespace !== atespace || row.sourceActorUid !== sourceActorUid
      || row.sourceActorName !== sourceActorName || row.templateUid !== templateUid || row.tagName !== tagName || row.state === "retired" || row.state === "retiring") {
      return undefined;
    }
    return row;
  }

  async recordReadyForClaim(claim: CachePublicationClaim, sourceActorUid: string, tag: SubstrateTag): Promise<boolean> {
    const key = hoverPreparedCacheKey(claim.scope);
    return this.db.$transaction(async tx => {
      const [current] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT task.id FROM "Task" AS task
        JOIN "SubstrateActorRun" AS run ON run."taskId" = task.id AND run."runId" = ${claim.runId}
          AND run."targetSha" = task."headSha"
        JOIN "MergeRequestLifecycle" AS lifecycle ON lifecycle."projectId" = task."projectId"
          AND lifecycle."mergeRequestIid" = task."mergeRequestIid"
          AND lifecycle.generation = COALESCE(task.generation, 1) AND lifecycle."headSha" = task."headSha"
        CROSS JOIN LATERAL ${prewarmLedgerRows(Prisma.sql`task."payloadJson"`)}
        WHERE task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND task.status = 'RUNNING'
          AND task.trigger = 'MR_REVIEW_VIEW_HOVER' AND task."projectId" = ${claim.scope.projectId} AND lifecycle.status = 'OPEN'
          AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AND task."headSha" = ${claim.scope.headSha}
          AND prewarm.value#>>'{runOwner}' = task."runOwner"
          AND prewarm.value#>>'{input,runId}' = run."runId"
          AND prewarm.value#>>'{input,baseSha}' = ${claim.scope.baseSha}
          AND prewarm.value#>>'{input,startSha}' = ${claim.scope.startSha}
          AND prewarm.value#>>'{input,language}' = ${claim.scope.language}
          AND prewarm.value#>>'{result,status}' = 'prewarmed'
          AND prewarm.value#>>'{result,dependencyDigest}' = ${claim.scope.dependencyDigest}
          AND run.state = 'running' AND run."actorUid" = ${sourceActorUid}
        FOR UPDATE OF task, run, lifecycle
      `);
      return current ? this.recordReady(key, sourceActorUid, tag, tx) : false;
    });
  }

  async recordReady(key: string, sourceActorUid: string, tag: SubstrateTag, db: CacheDb = this.db): Promise<boolean> {
    const { metadata, status, scope, sourceActor } = tag;
    const snapshot = status?.snapshot;
    if (!uuid.test(metadata.uid) || !/^[1-9][0-9]*$/.test(metadata.version) || metadata.deleteTime || scope !== 1
      || snapshot?.fidelity !== 1 || snapshot?.owner !== 2 || snapshot.durableSnapshot?.state !== 2
      || !status?.actorTemplateUid || (snapshot.actorTemplateUid && snapshot.actorTemplateUid !== status.actorTemplateUid)
      || sourceActor.atespace !== metadata.atespace
      || (status.sourceActorUid && status.sourceActorUid !== sourceActorUid)) return false;
    const saved = await db.substrateHoverCache.updateMany({
      where: { key, atespace: metadata.atespace, tagName: metadata.name, sourceActorUid, sourceActorName: sourceActor.name, templateUid: status.actorTemplateUid,
        OR: [{ state: "preparing", tagUid: null }, { state: "ready", tagUid: metadata.uid, tagVersion: metadata.version }] },
      data: { state: "ready", tagUid: metadata.uid, tagVersion: metadata.version },
    });
    return saved.count === 1;
  }

  async get(key: string, templateUid: string) {
    const row = await this.db.substrateHoverCache.findFirst({
      where: { key, templateUid, state: "ready", expiresAt: { gt: new Date() } },
    });
    return row?.tagUid ? { cacheKey: row.key, atespace: row.atespace, name: row.tagName, uid: row.tagUid } : undefined;
  }

  async expired(atespace: string, now: Date, after: string, limit: number): Promise<string[]> {
    const rows = await this.db.substrateHoverCache.findMany({
      where: { atespace, key: { gt: after }, expiresAt: { lte: now }, state: { in: ["preparing", "ready", "retiring"] },
        borrowers: { none: { state: { not: "released" } } } },
      orderBy: { key: "asc" }, take: limit, select: { key: true },
    });
    return rows.map(row => row.key);
  }

  async unpublished(key: string, now: Date) {
    const rows = await this.db.$transaction(tx => tx.$queryRaw<Array<{ atespace: string; name: string; sourceRunId: string }>>(Prisma.sql`
      SELECT cache.atespace, cache."tagName" AS name, cache."sourceRunId"
      FROM "SubstrateHoverCache" AS cache
      JOIN "SubstrateActorRun" AS producer ON producer."runId" = cache."sourceRunId"
        AND producer."actorUid" = cache."sourceActorUid" AND producer.state = 'released'
      WHERE cache.key = ${key} AND cache.state = 'preparing' AND cache."tagUid" IS NULL
        AND cache."expiresAt" <= ${now}
    `));
    return rows[0];
  }

  async retireUnpublished(key: string, sourceRunId: string, now: Date): Promise<void> {
    await this.db.$transaction(tx => tx.$executeRaw(Prisma.sql`
      UPDATE "SubstrateHoverCache" AS cache SET state = 'retired'
      WHERE cache.key = ${key} AND cache."sourceRunId" = ${sourceRunId}
        AND cache.state = 'preparing' AND cache."tagUid" IS NULL AND cache."expiresAt" <= ${now}
        AND EXISTS (SELECT 1 FROM "SubstrateActorRun" AS producer
          WHERE producer."runId" = cache."sourceRunId" AND producer."actorUid" = cache."sourceActorUid"
            AND producer.state = 'released')
    `));
  }

  async beginRetirement(key: string, now: Date): Promise<SubstrateMetadata | undefined> {
    return this.db.$transaction(async tx => {
      const [guard] = await tx.$queryRaw<Array<{ key: string }>>(Prisma.sql`
        SELECT key FROM "SubstrateHoverCache" WHERE key = ${key} FOR UPDATE
      `);
      if (!guard) return undefined;
      const entry = await tx.substrateHoverCache.findFirst({ where: {
        key, state: { in: ["ready", "retiring"] }, expiresAt: { lte: now }, borrowers: { none: { state: { not: "released" } } },
      } });
      if (!entry?.tagUid || !entry.tagVersion) return undefined;
      await tx.substrateHoverCache.update({ where: { key }, data: { state: "retiring" } });
      return { atespace: entry.atespace, name: entry.tagName, uid: entry.tagUid, version: entry.tagVersion };
    });
  }

  async confirmRetirement(key: string, uid: string): Promise<boolean> {
    const saved = await this.db.substrateHoverCache.updateMany({ where: { key, tagUid: uid, state: "retiring" }, data: { state: "retired" } });
    return saved.count === 1;
  }
}
