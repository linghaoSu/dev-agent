import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { REVIEW_TRIGGERS } from "../../trigger-traits.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

const taskKey = "substrateViewPrewarm";
const sha = /^[a-f0-9]{40}$/;
const runIdPattern = /^view-prewarm-[a-f0-9]{40}$/;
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
export interface SubstrateViewPrewarmInput {
  mode: "prewarm";
  language: "vue" | "go";
  runId: string;
  repositoryUrl: string;
  headSha: string;
  baseSha: string;
  startSha: string;
  budgetMs: number;
}
export interface SubstrateViewPrewarmResult {
  status: "prewarmed" | "partial" | "failed";
  preparedRoots: number;
}
type Ledger = { runOwner: string; input: SubstrateViewPrewarmInput; result?: SubstrateViewPrewarmResult; };

const runIdFor = (taskId: string) => "view-prewarm-" + createHash("sha256").update(taskId).digest("hex").slice(0, 40);

export function parseSubstrateViewPrewarmInput(value: unknown, repositoryOrigin: string): SubstrateViewPrewarmInput | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as SubstrateViewPrewarmInput;
  if (input.mode !== "prewarm" || (input.language !== "go" && input.language !== "vue")
    || typeof input.runId !== "string" || !runIdPattern.test(input.runId)
    || ![input.headSha, input.baseSha, input.startSha].every(value => typeof value === "string" && sha.test(value))
    || !Number.isSafeInteger(input.budgetMs) || input.budgetMs < 1000 || input.budgetMs > 300_000
    || typeof input.repositoryUrl !== "string" || input.repositoryUrl.length > 2048) return undefined;
  const url = URL.parse(input.repositoryUrl);
  if (!url || url.protocol !== "https:" || url.origin !== repositoryOrigin || !url.pathname.endsWith(".git")
    || url.username || url.password || url.search || url.hash) return undefined;
  const { mode, language, runId, headSha, baseSha, startSha, budgetMs } = input;
  return { mode, language, runId, repositoryUrl: url.href, headSha, baseSha, startSha, budgetMs };
}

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
    const { status, preparedRoots } = received;
    if (!["prewarmed", "partial", "failed"].includes(status) || !Number.isSafeInteger(preparedRoots)
      || preparedRoots < 0 || preparedRoots > 64 || (status === "failed" && preparedRoots !== 0)) return Promise.resolve("invalid");
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ taskId: string; ledger: Ledger }[]>(Prisma.sql`
        SELECT task.id AS "taskId", ${ledger} AS ledger ${actorScope(actor)} AND run."runId" = ${runId}
        FOR UPDATE OF task, lifecycle, run
      `);
      if (!row) return "missing";
      const { headSha, baseSha, startSha } = row.ledger.input;
      if (headSha !== received.headSha || baseSha !== received.baseSha || startSha !== received.startSha) return "invalid";
      const result = { status, preparedRoots };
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
