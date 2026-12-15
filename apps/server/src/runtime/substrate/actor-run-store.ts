import { Prisma, type PrismaClient, type SubstrateActorRun } from "@prisma/client";

interface ActorRef { atespace: string; name: string; }

export class ActorCacheUnavailable extends Error {
  constructor() { super("Native Actor cache is no longer available"); }
}

export interface ActorRunCacheSource extends ActorRef {
  cacheKey: string;
  uid: string;
}

export interface ActorRunIntent {
  runId: string;
  taskId: string;
  sessionId?: string;
  reviewScope?: string;
  actor: ActorRef;
  actorTemplate: ActorRef;
  planHash: string;
  templateVersion: string;
  targetSha: string;
  sourceCache?: ActorRunCacheSource;
}

export interface ActorRunProgress {
  state: SubstrateActorRun["state"];
  actorUid?: string;
  policyUid?: string;
}

export interface ActorRun extends ActorRunIntent {
  revision: number;
  progress: ActorRunProgress;
}

export interface ActorRunStore {
  reserve(intent: ActorRunIntent): Promise<ActorRun>;
  get(runId: string): Promise<ActorRun | undefined>;
  compareAndSet(runId: string, revision: number, next: ActorRunProgress): Promise<ActorRun | undefined>;
}

type ActorRunDb = Pick<PrismaClient, "substrateActorRun" | "$transaction">;

export class PrismaActorRunStore implements ActorRunStore {
  constructor(private readonly db: ActorRunDb) {}

  async reserve(intent: ActorRunIntent): Promise<ActorRun> {
    const { runId, taskId, sessionId, actor, actorTemplate, planHash, templateVersion, targetSha, sourceCache } = intent;
    const data = {
      runId, taskId, sessionId: sessionId ?? null, atespace: actor.atespace, actorName: actor.name, templateSpace: actorTemplate.atespace,
      templateName: actorTemplate.name, planHash, templateVersion, targetSha, reviewScope: intent.reviewScope ?? null,
      sourceCacheKey: sourceCache?.cacheKey ?? null, sourceTagName: sourceCache?.name ?? null, sourceTagUid: sourceCache?.uid ?? null,
    };
    const matches = (row: SubstrateActorRun) => Object.entries(data).every(([key, value]) => row[key as keyof typeof data] === value);
    if (sourceCache) {
      if (!this.db.$transaction || actor.atespace !== sourceCache.atespace) throw new Error("Invalid native Actor cache scope");
      return this.db.$transaction(async tx => {
        const [guard] = await tx.$queryRaw<Array<{ key: string }>>(Prisma.sql`
          SELECT key FROM "SubstrateHoverCache" WHERE key = ${sourceCache.cacheKey} FOR UPDATE
        `);
        if (!guard) throw new ActorCacheUnavailable();
        const existing = await tx.substrateActorRun.findUnique({ where: { runId } });
        if (existing) {
          if (!matches(existing)) throw new Error("Substrate Actor run conflicts with an existing reservation");
          return toActorRun(existing);
        }
        const ready = await tx.substrateHoverCache.findFirst({ where: { key: sourceCache.cacheKey, state: "ready",
          tagUid: sourceCache.uid, tagName: sourceCache.name, atespace: sourceCache.atespace, expiresAt: { gt: new Date() } } });
        if (!ready) throw new ActorCacheUnavailable();
        return toActorRun(await tx.substrateActorRun.create({ data }));
      });
    }
    try {
      if (!intent.reviewScope || sessionId) return toActorRun(await this.db.substrateActorRun.create({ data }));
      return await this.db.$transaction(async tx => {
        const [saved] = await tx.$queryRaw<{ runId: string; actorName: string; actorUid: string; policyUid: string }[]>(Prisma.sql`
          SELECT "runId", "actorName", "actorUid", "policyUid" FROM "SubstrateActorRun"
          WHERE state = 'parked' AND "historyKey" = '' AND "sessionId" IS NULL AND "reviewScope" = ${intent.reviewScope}
            AND atespace = ${actor.atespace} AND "templateSpace" = ${actorTemplate.atespace}
            AND "templateName" = ${actorTemplate.name} AND "templateVersion" = ${templateVersion}
            AND "targetSha" <> ${targetSha} AND "actorUid" IS NOT NULL AND "policyUid" IS NOT NULL
            AND "updatedAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour'
          ORDER BY "updatedAt" DESC LIMIT 1 FOR UPDATE SKIP LOCKED
        `);
        if (!saved) return toActorRun(await tx.substrateActorRun.create({ data }));
        await tx.substrateActorRun.update({ where: { runId: saved.runId },
          data: { state: "released", historyKey: saved.runId, revision: { increment: 1 } } });
        return toActorRun(await tx.substrateActorRun.create({ data: {
          ...data, actorName: saved.actorName, actorUid: saved.actorUid, policyUid: saved.policyUid, state: "rotating",
        } }));
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      const row = await this.db.substrateActorRun.findUnique({ where: { runId } });
      if (!row || Object.entries(data).some(([key, value]) =>
        !(key === "actorName" && intent.reviewScope && row.actorUid) && row[key as keyof typeof data] !== value)) {
        throw new Error("Substrate Actor run conflicts with an existing reservation");
      }
      return toActorRun(row);
    }
  }

  async get(runId: string): Promise<ActorRun | undefined> {
    const row = await this.db.substrateActorRun.findUnique({ where: { runId } });
    return row ? toActorRun(row) : undefined;
  }

  async compareAndSet(runId: string, revision: number, next: ActorRunProgress): Promise<ActorRun | undefined> {
    const { state, actorUid, policyUid } = next;
    const guards: Prisma.SubstrateActorRunWhereInput[] = [];
    if (actorUid !== undefined) guards.push({ OR: [{ actorUid: null }, { actorUid }] });
    if (policyUid !== undefined) guards.push({ OR: [{ policyUid: null }, { policyUid }] });
    const [row] = await this.db.substrateActorRun.updateManyAndReturn({
      where: { runId, revision, state: { not: "released" }, AND: guards },
      data: {
        state, revision: { increment: 1 },
        ...(actorUid !== undefined && { actorUid }),
        ...(policyUid !== undefined && { policyUid }),
      },
    });
    return row ? toActorRun(row) : undefined;
  }
}

function toActorRun(row: SubstrateActorRun): ActorRun {
  return {
    runId: row.runId, taskId: row.taskId,
    ...(row.reviewScope && { reviewScope: row.reviewScope }),
    ...(row.sessionId !== null && { sessionId: row.sessionId }),
    actor: { atespace: row.atespace, name: row.actorName },
    actorTemplate: { atespace: row.templateSpace, name: row.templateName },
    planHash: row.planHash, templateVersion: row.templateVersion, targetSha: row.targetSha, revision: row.revision,
    ...(row.sourceCacheKey && row.sourceTagName && row.sourceTagUid ? { sourceCache: {
      cacheKey: row.sourceCacheKey, atespace: row.atespace, name: row.sourceTagName, uid: row.sourceTagUid,
    } } : {}),
    progress: {
      state: row.state,
      ...(row.actorUid !== null && { actorUid: row.actorUid }),
      ...(row.policyUid !== null && { policyUid: row.policyUid }),
    },
  };
}
