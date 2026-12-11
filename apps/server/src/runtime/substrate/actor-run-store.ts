import { Prisma, type PrismaClient, type SubstrateActorRun } from "@prisma/client";

interface ActorRef { atespace: string; name: string; }

export interface ActorRunIntent {
  runId: string;
  taskId: string;
  sessionId?: string;
  actor: ActorRef;
  actorTemplate: ActorRef;
  planHash: string;
  templateVersion: string;
  targetSha: string;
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

type ActorRunDb = Pick<PrismaClient, "substrateActorRun">;

export class PrismaActorRunStore implements ActorRunStore {
  constructor(private readonly db: ActorRunDb) {}

  async reserve(intent: ActorRunIntent): Promise<ActorRun> {
    const { runId, taskId, sessionId, actor, actorTemplate, planHash, templateVersion, targetSha } = intent;
    const data = {
      runId, taskId, sessionId: sessionId ?? null, atespace: actor.atespace, actorName: actor.name, templateSpace: actorTemplate.atespace,
      templateName: actorTemplate.name, planHash, templateVersion, targetSha,
    };
    try {
      return toActorRun(await this.db.substrateActorRun.create({ data }));
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      const row = await this.db.substrateActorRun.findUnique({ where: { runId } });
      if (!row || Object.entries(data).some(([key, value]) => row[key as keyof typeof data] !== value)) {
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
    ...(row.sessionId !== null && { sessionId: row.sessionId }),
    actor: { atespace: row.atespace, name: row.actorName },
    actorTemplate: { atespace: row.templateSpace, name: row.templateName },
    planHash: row.planHash, templateVersion: row.templateVersion, targetSha: row.targetSha, revision: row.revision,
    progress: {
      state: row.state,
      ...(row.actorUid !== null && { actorUid: row.actorUid }),
      ...(row.policyUid !== null && { policyUid: row.policyUid }),
    },
  };
}
