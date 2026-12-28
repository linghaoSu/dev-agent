import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { REVIEW_TRIGGERS } from "../../trigger-traits.ts";
import { isVueDependencyFailure, parseSubstrateViewPrewarmInput, type SubstrateViewPrewarmInput, type SubstrateViewPrewarmResult } from "../../ports/review-view-hover.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

const taskKey = "substrateViewPrewarm";
const partitionKeys = { go: "substrateViewPrewarmGo", vue: "substrateViewPrewarmVue", reviewVue: "substrateReviewPrewarmVue" };
export type PrewarmPartition = keyof typeof partitionKeys;

export function prewarmLedgerRows(payload: Prisma.Sql, hoverOnly = false) {
  const keys = [taskKey, partitionKeys.go, partitionKeys.vue];
  if (!hoverOnly) keys.push(partitionKeys.reviewVue);
  return Prisma.sql`(SELECT key, ${payload}->key AS value
    FROM unnest(ARRAY[${Prisma.join(keys)}]::text[]) AS keys(key)) AS prewarm`;
}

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
const ledger = Prisma.sql`prewarm.value`;
const prewarmRows = prewarmLedgerRows(Prisma.sql`task."payloadJson"`);
const isBound = Prisma.sql`${ledger}->>'runOwner' = task."runOwner"
  AND ${ledger}#>>'{input,headSha}' = task."headSha"
  AND ${ledger}#>>'{input,baseSha}' = task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}'
  AND ${ledger}#>>'{input,startSha}' = COALESCE(task."payloadJson"#>>'{reviewViewHover,prewarm,startSha}',
    task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}')`;

type Db = Pick<PrismaClient, "$transaction" | "$queryRaw">;
type Claim = { taskId: string; runOwner: string };
type Ledger = { runOwner: string; input: SubstrateViewPrewarmInput; result?: SubstrateViewPrewarmResult; };

const runIdFor = (taskId: string, partition?: PrewarmPartition) => "view-prewarm-" + createHash("sha256")
  .update(partition ? JSON.stringify([taskId, partition]) : taskId).digest("hex").slice(0, 40);

function actorScope(actor: SubstrateActorIdentity) {
  return Prisma.sql`${scope}
    CROSS JOIN LATERAL ${prewarmRows}
    JOIN "SubstrateActorRun" AS run ON run."runId" = ${ledger}#>>'{input,runId}'
      AND run."taskId" = task.id AND run."targetSha" = task."headSha"
    WHERE ${live} AND ${isBound} AND run.atespace = ${actor.atespace} AND run."actorName" = ${actor.name}
      AND run."actorUid" = ${actor.uid} AND run.state IN ('starting', 'running')`;
}

export class SubstrateViewPrewarmReceipts {
  constructor(private readonly db: Db, private readonly repositoryOrigin: string) {}

  async hasWaitingReview(projectIds: number[]): Promise<boolean> {
    if (!projectIds.length) return false;
    // A claimed native review has priority even while it is preparing its first Actor reservation.
    const [waiting] = await this.db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT review.id FROM "Task" AS review
      LEFT JOIN "SubstrateActorRun" AS run ON run."runId" = review.id
      WHERE review.status = 'RUNNING' AND review."projectId" IN (${Prisma.join(projectIds)})
        AND review.trigger::text IN (${Prisma.join([...REVIEW_TRIGGERS])})
        AND review."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND review."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
        AND (run.state IS NULL OR run.state IN ('planned', 'creating', 'policy', 'rotating', 'starting'))
      LIMIT 1`);
    return !!waiting;
  }

  stage(claim: Claim, value: Omit<SubstrateViewPrewarmInput, "runId" | "mode">,
    partition?: PrewarmPartition): Promise<SubstrateViewPrewarmInput | undefined> {
    if (partition && (partition === "reviewVue" ? "vue" : partition) !== value.language) return Promise.resolve(undefined);
    const key = partition ? partitionKeys[partition] : taskKey;
    const input = parseSubstrateViewPrewarmInput({ ...value, mode: "prewarm", runId: runIdFor(claim.taskId, partition) }, this.repositoryOrigin);
    if (!input) return Promise.resolve(undefined);
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ ledger: Ledger | null }[]>(Prisma.sql`
        SELECT task."payloadJson"->${key}::text AS ledger ${scope}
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
        SET "payloadJson" = jsonb_set("payloadJson"::jsonb, ARRAY[${key}::text], ${JSON.stringify(entry)}::jsonb)
        WHERE id = ${claim.taskId}`);
      return entry.input;
    });
  }

  // A visual review can request its own package store even when no view
  // was scheduled. All contenders for the first build share one dedupe key.
  async reviewStoreRetryAfter(claim: Claim, parent: import("@ci-agent/shared").Task) {
    if (parent.id !== claim.taskId || !parent.headSha || !parent.mergeRequest || !parent.generation) return;
    const [row] = await this.db.$queryRaw<{ id: string | null; blocked: boolean | null }[]>(Prisma.sql`
      SELECT previous.id, previous.blocked FROM "Task" AS current_review
      JOIN "MergeRequestLifecycle" AS mr ON mr."projectId" = current_review."projectId"
        AND mr."mergeRequestIid" = current_review."mergeRequestIid" AND mr.generation = current_review.generation
        AND mr."headSha" = current_review."headSha" AND mr.status = 'OPEN'
      LEFT JOIN LATERAL (
        SELECT task.id, bool_or(task.status IN ('PENDING','RUNNING') OR (source.id = current_review.id AND (
          task."payloadJson"->${partitionKeys.reviewVue}::text IS NOT NULL
          OR COALESCE(task."payloadJson"#>>'{reviewViewHover,prewarm,reviewStoreOnly}', 'false') = 'true'
        ))) OVER () AS blocked
        ${scope}
        WHERE task.trigger = 'MR_REVIEW_VIEW_HOVER' AND task.agent = current_review.agent
          AND task."projectId" = current_review."projectId" AND task."projectPath" = current_review."projectPath"
          AND task."mergeRequestIid" = current_review."mergeRequestIid" AND task.generation = current_review.generation
          AND task."headSha" = current_review."headSha" AND task."payloadJson"#>>'{reviewViewHover,viewId}' IS NULL
          AND task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}' IS NOT NULL
        ORDER BY task."createdAt" DESC, task.id DESC LIMIT 1
      ) AS previous ON true
      WHERE current_review.id = ${claim.taskId} AND current_review.agent = 'codex'
        AND current_review."projectId" = ${parent.project.id} AND current_review."projectPath" = ${parent.project.pathWithNamespace}
        AND current_review."mergeRequestIid" = ${parent.mergeRequest.iid} AND current_review.generation = ${parent.generation}
        AND current_review."headSha" = ${parent.headSha}
        AND current_review."runOwner" = ${claim.runOwner} AND current_review.status = 'RUNNING'
        AND current_review."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND current_review.trigger IN ('MR_ASSIGNED_REVIEW','MR_UPDATED_REVIEW','SLASH_REVIEW')
        AND NOT current_review."privateReviewQuestion"
        AND current_review."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
        AND current_review."payloadJson"->>'substrateVisualVerification' = 'enabled'`);
    return row && !row.blocked ? row.id ?? "initial" : undefined;
  }

  async reviewStorePending(claim: Claim, refs: { headSha: string; baseSha: string; startSha: string }) {
    const entry = Prisma.sql`task."payloadJson"->${partitionKeys.reviewVue}::text`;
    const [row] = await this.db.$queryRaw<{ staged: boolean }[]>(Prisma.sql`
      SELECT (${entry}->>'runOwner' = task."runOwner") AS staged ${scope}
      WHERE ${live} AND source.id = ${claim.taskId} AND source."runOwner" = ${claim.runOwner}
        AND source.status = 'RUNNING' AND source."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND task."projectPath" = source."projectPath" AND task."headSha" = ${refs.headSha}
        AND task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}' = ${refs.baseSha}
        AND COALESCE(task."payloadJson"#>>'{reviewViewHover,prewarm,startSha}',
                     task."payloadJson"#>>'{reviewViewHover,prewarm,baseSha}') = ${refs.startSha}
        AND (${entry}->'result' IS NULL OR ${entry}#>>'{result,dependencyDigest}' IS NOT NULL)
      LIMIT 1`);
    return row ? row.staged ? "preparing" : "starting" : undefined;
  }

  // Restore only an independently published prewarm. An ordinary review
  // Actor and a regular Vue hover producer are never eligible sources.
  async reviewStoreDigest(claim: Claim, refs: { headSha: string; baseSha: string; startSha: string }, templateUid: string) {
    const entry = Prisma.sql`producer."payloadJson"->${partitionKeys.reviewVue}::text`;
    const rows = await this.db.$queryRaw<{ digest: string }[]>(Prisma.sql`
      SELECT DISTINCT ${entry}#>>'{result,dependencyDigest}' AS digest
      FROM "Task" AS task
      JOIN "MergeRequestLifecycle" AS lifecycle ON lifecycle."projectId" = task."projectId"
        AND lifecycle."mergeRequestIid" = task."mergeRequestIid" AND lifecycle.generation = task.generation
        AND lifecycle.status = 'OPEN' AND lifecycle."headSha" = task."headSha"
      JOIN "Task" AS producer ON producer."projectId" = task."projectId" AND producer."projectPath" = task."projectPath"
        AND producer."mergeRequestIid" = task."mergeRequestIid" AND producer.generation = task.generation
        AND producer."headSha" = task."headSha" AND producer.trigger = 'MR_REVIEW_VIEW_HOVER'
        AND producer.status = 'COMPLETED' AND producer."payloadJson"#>>'{reviewViewHover,viewId}' IS NULL
      JOIN "SubstrateActorRun" AS run ON run."taskId" = producer.id AND run."runId" = ${entry}#>>'{input,runId}'
        AND run."targetSha" = task."headSha" AND run."sourceCacheKey" IS NULL
      JOIN "SubstrateHoverCache" AS cache ON cache."sourceRunId" = run."runId" AND cache."sourceActorUid" = run."actorUid"
        AND cache."templateUid" = ${templateUid} AND cache.state = 'ready' AND cache."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND task.status = 'RUNNING'
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND task.trigger::text IN (${Prisma.join([...REVIEW_TRIGGERS])}) AND task."headSha" = ${refs.headSha}
        AND ${entry}#>>'{input,language}' = 'vue' AND ${entry}#>>'{input,headSha}' = task."headSha"
        AND ${entry}#>>'{input,baseSha}' = ${refs.baseSha} AND ${entry}#>>'{input,startSha}' = ${refs.startSha}
        AND ${entry}#>>'{result,status}' = 'prewarmed'
        AND ${entry}#>>'{result,dependencyDigest}' ~ '^[a-f0-9]{64}$'
      LIMIT 2
    `);
    return rows.length === 1 ? rows[0]?.digest : undefined;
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
    const { status, preparedRoots, dependencyDigest, vueFailure } = received;
    if (!["prewarmed", "partial", "failed"].includes(status) || !Number.isSafeInteger(preparedRoots)
      || preparedRoots < 0 || preparedRoots > 64 || (status === "failed" && preparedRoots !== 0)
      || (dependencyDigest !== undefined && (status !== "prewarmed" || preparedRoots === 0
        || typeof dependencyDigest !== "string" || !/^[a-f0-9]{64}$/.test(dependencyDigest)))) return Promise.resolve("invalid");
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ taskId: string; key: string; ledger: Ledger }[]>(Prisma.sql`
        SELECT task.id AS "taskId", prewarm.key, ${ledger} AS ledger ${actorScope(actor)} AND run."runId" = ${runId}
        FOR UPDATE OF task, lifecycle, run
      `);
      if (!row) return "missing";
      const { headSha, baseSha, startSha } = row.ledger.input;
      if (headSha !== received.headSha || baseSha !== received.baseSha || startSha !== received.startSha) return "invalid";
      if (vueFailure !== undefined && (status === "prewarmed" || row.ledger.input.language !== "vue"
        || !isVueDependencyFailure(vueFailure, "prewarm"))) return "invalid";
      const result = { status, preparedRoots, ...(vueFailure && { vueFailure }), ...(dependencyDigest && { dependencyDigest }) };
      if (row.ledger.result) return isDeepStrictEqual(row.ledger.result, result) ? "accepted" : "conflict";
      await tx.$executeRaw(Prisma.sql`UPDATE "Task"
        SET "payloadJson" = jsonb_set("payloadJson"::jsonb, ARRAY[${row.key}::text, 'result'], ${JSON.stringify(result)}::jsonb)
        WHERE id = ${row.taskId}`);
      return "accepted";
    });
  }

  async read(claim: Claim, runId: string) {
    const [row] = await this.db.$queryRaw<{ result: SubstrateViewPrewarmResult | null }[]>(Prisma.sql`
      SELECT ${ledger}->'result' AS result ${scope} CROSS JOIN LATERAL ${prewarmRows} WHERE ${live} AND ${isBound}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND ${ledger}#>>'{input,runId}' = ${runId}
    `);
    return row && { result: row.result };
  }
}
