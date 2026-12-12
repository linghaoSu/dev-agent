import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { REVIEW_TRIGGERS } from "../../trigger-traits.ts";
import { parseSubstrateViewPrewarmInput, type SubstrateViewPrewarmInput, type SubstrateViewPrewarmResult } from "../../ports/review-view-hover.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

const taskKey = "substrateViewPrewarm";
const scope = Prisma.sql`
  FROM "Task" AS task
  JOIN "Task" AS source ON source.id = task."payloadJson"#>>'{reviewViewHover,reviewTaskId}'
    AND source.trigger::text IN (${Prisma.join([...REVIEW_TRIGGERS])})
    AND source."projectId" = task."projectId" AND source."mergeRequestIid" = task."mergeRequestIid"
    AND source.generation IS NOT DISTINCT FROM task.generation AND source."headSha" = task."headSha"
  JOIN "MergeRequestLifecycle" AS lifecycle
    ON lifecycle."projectId" = task."projectId" AND lifecycle."mergeRequestIid" = task."mergeRequestIid"
    AND lifecycle.generation = COALESCE(task.generation, 1) AND lifecycle."headSha" = task."headSha"`;
const live = Prisma.sql`task.trigger = 'MR_REVIEW_VIEW_HOVER' AND task.status = 'RUNNING'
  AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AND lifecycle.status = 'OPEN'
  AND task."payloadJson"#>>'{reviewViewHover,viewId}' IS NULL`;
const ledger = Prisma.sql`task."payloadJson"->${taskKey}::text`;
const isBound = Prisma.sql`${ledger}->>'runOwner' = task."runOwner"
  AND ${ledger}#>>'{input,headSha}' = task."headSha"
  AND ${ledger}#>>'{input,baseSha}' = task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}'
  AND ${ledger}#>>'{input,startSha}' = COALESCE(task."payloadJson"#>>'{reviewViewHover,prewarm,startSha}',
    task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}')`;

type Db = Pick<PrismaClient, "$transaction" | "$queryRaw">;
type Claim = { taskId: string; runOwner: string };
type Ledger = { runOwner: string; input: SubstrateViewPrewarmInput; result?: SubstrateViewPrewarmResult; };

const runIdFor = (taskId: string) => "view-prewarm-" + createHash("sha256").update(taskId).digest("hex").slice(0, 40);

function actorScope(actor: SubstrateActorIdentity) {
  return Prisma.sql`${scope}
    JOIN "SubstrateActorRun" AS run ON run."runId" = ${ledger}#>>'{input,runId}'
      AND run."taskId" = task.id AND run."targetSha" = task."headSha"
    WHERE ${live} AND ${isBound} AND run.atespace = ${actor.atespace} AND run."actorName" = ${actor.name}
      AND run."actorUid" = ${actor.uid} AND run.state IN ('starting', 'running')`;
}

export class SubstrateViewPrewarmReceipts {
  constructor(private readonly db: Db, private readonly repositoryOrigin: string) {}

  stage(claim: Claim, value: Omit<SubstrateViewPrewarmInput, "runId" | "mode">): Promise<SubstrateViewPrewarmInput | undefined> {
    const input = parseSubstrateViewPrewarmInput({ ...value, mode: "prewarm", runId: runIdFor(claim.taskId) }, this.repositoryOrigin);
    if (!input) return Promise.resolve(undefined);
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ ledger: Ledger | null }[]>(Prisma.sql`
        SELECT ${ledger} AS ledger ${scope}
        WHERE ${live} AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND task."headSha" = ${value.headSha}
          AND task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}' = ${value.baseSha}
          AND COALESCE(task."payloadJson"#>>'{reviewViewHover,prewarm,startSha}', task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}')
            = ${value.startSha}
        FOR UPDATE OF task, lifecycle
      `);
      if (!row) return undefined;
      const previous = row.ledger;
      if (previous && !isDeepStrictEqual(previous.input, { ...input, budgetMs: previous.input.budgetMs })) return undefined;
      const entry = { ...(previous ?? { input }), runOwner: claim.runOwner };
      await tx.$executeRaw(Prisma.sql`UPDATE "Task"
        SET "payloadJson" = jsonb_set("payloadJson"::jsonb, ARRAY[${taskKey}::text], ${JSON.stringify(entry)}::jsonb)
        WHERE id = ${claim.taskId}`);
      return entry.input;
    });
  }

  async input(actor: SubstrateActorIdentity) {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT ${ledger}->'input' AS input ${actorScope(actor)} AND ${ledger}->'result' IS NULL
    `);
    return parseSubstrateViewPrewarmInput(row?.input, this.repositoryOrigin);
  }

  record(actor: SubstrateActorIdentity, runId: string, value: unknown): Promise<"accepted" | "conflict" | "missing" | "invalid"> {
    if (!value || typeof value !== "object") return Promise.resolve("invalid");
    const received = value as SubstrateViewPrewarmResult & Pick<SubstrateViewPrewarmInput, "headSha" | "baseSha" | "startSha">;
    const { status, preparedRoots, dependencyDigest } = received;
    if (!["prewarmed", "partial", "failed"].includes(status) || !Number.isSafeInteger(preparedRoots)
      || preparedRoots < 0 || preparedRoots > 64 || (status === "failed" && preparedRoots !== 0)
      || (dependencyDigest !== undefined && (status !== "prewarmed" || preparedRoots === 0
        || typeof dependencyDigest !== "string" || !/^[a-f0-9]{64}$/.test(dependencyDigest)))) return Promise.resolve("invalid");
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ taskId: string; ledger: Ledger }[]>(Prisma.sql`
        SELECT task.id AS "taskId", ${ledger} AS ledger ${actorScope(actor)} AND run."runId" = ${runId}
        FOR UPDATE OF task, lifecycle, run
      `);
      if (!row) return "missing";
      const { headSha, baseSha, startSha } = row.ledger.input;
      if (headSha !== received.headSha || baseSha !== received.baseSha || startSha !== received.startSha) return "invalid";
      if (dependencyDigest && row.ledger.input.language !== "go") return "invalid";
      const result = { status, preparedRoots, ...(dependencyDigest && { dependencyDigest }) };
      if (row.ledger.result) return isDeepStrictEqual(row.ledger.result, result) ? "accepted" : "conflict";
      await tx.$executeRaw(Prisma.sql`UPDATE "Task"
        SET "payloadJson" = jsonb_set("payloadJson"::jsonb, ARRAY[${taskKey}::text, 'result'], ${JSON.stringify(result)}::jsonb)
        WHERE id = ${row.taskId}`);
      return "accepted";
    });
  }

  async read(claim: Claim, runId: string) {
    const [row] = await this.db.$queryRaw<{ result: SubstrateViewPrewarmResult | null }[]>(Prisma.sql`
      SELECT ${ledger}->'result' AS result ${scope} WHERE ${live} AND ${isBound}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND ${ledger}#>>'{input,runId}' = ${runId}
    `);
    return row && { result: row.result };
  }
}
