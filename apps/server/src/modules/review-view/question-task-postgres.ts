import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { DockerPrivateEvidenceFailureReceipt, DockerPrivateEvidenceIdentity, DockerPrivateEvidenceResult } from "@ci-agent/runner/src/docker-private-evidence.ts";

import { AX_WORKSPACE_EXECUTION_PREFIX } from "../../runtime/ax/workspace/ax-workspace.ts";
import type { DockerPrivateQuestionAdmission, DockerPrivateQuestionLaunch, PrivateQuestionExecution, PrivateQuestionRoute, PrivateReviewQuestionPromptInput, PrivateReviewQuestionTask, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import {
  currentReviewQuestionView, pinnedReviewQuestion, postgresReviewViewQuestions,
} from "./ask-store-postgres.ts";
import { ReviewViewQuestionConflictError, type AskScope } from "./ask-store.ts";

class QuestionProducerUnavailable extends Error {}

const binding = Prisma.sql`q."taskId" = t.id AND t."privateReviewQuestion"
  AND t.trigger = 'SESSION_ASK' AND t.agent = 'codex'
  AND t."projectId" = v."projectId" AND t."mergeRequestIid" = v."mergeRequestIid"
  AND q."viewId" = v.id AND t.generation = q.generation AND t."headSha" = q."headSha"`;
// Older AX tasks may have no runnerRoute marker. Docker is always explicit.
const axQuestionRoute = Prisma.sql`COALESCE(t."payloadJson"->>'runnerRoute', 'ax') = 'ax'`;
const newestReadyView = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "ReviewView" newer WHERE newer."projectId" = v."projectId"
    AND newer."mergeRequestIid" = v."mergeRequestIid" AND newer.generation = v.generation
    AND newer.status = 'READY' AND (newer."createdAt", newer.id) > (v."createdAt", v.id))`;
const currentBinding = Prisma.sql`${pinnedReviewQuestion} AND ${currentReviewQuestionView}`;
const credentialReleased = Prisma.sql`NOT EXISTS (SELECT 1 FROM "AxCredentialReservation" r WHERE r."taskId" = t.id)`;

const pendingDockerBinding = Prisma.sql`${binding} AND ${currentBinding} AND ${newestReadyView}
  AND t.status = 'PENDING' AND t."startedAt" IS NULL AND t."runOwner" IS NULL AND t."runClaimUntil" IS NULL
  AND t."runnerExecutionJson" IS NULL AND q.status = 'PENDING' AND q."stagedExecution" IS NULL
  AND q."stagedAnswer" IS NULL AND ${credentialReleased}
  AND t."payloadJson"->>'runnerRoute' = 'docker'
  AND (t."payloadJson" @> '{"providerResolved":{"actual":"custom","gateway":"codex-apikey","nativeMethod":"apiKey"}}'::jsonb
    OR t."payloadJson" @> '{"providerResolved":{"actual":"native","nativeMethod":"oauth"}}'::jsonb)
  AND jsonb_typeof(t."payloadJson"#>'{providerResolved,credentialId}') = 'string'
  AND jsonb_typeof(t."payloadJson"#>'{providerResolved,model}') = 'string'`;

function claimed(taskId: string, runOwner: string) {
  return Prisma.sql`t.id = ${taskId} AND t."runOwner" = ${runOwner} AND t.status = 'RUNNING'
    AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AND ${binding}`;
}

function lockedTask(taskId: string) {
  return Prisma.sql`WITH t AS MATERIALIZED (SELECT * FROM "Task" WHERE id = ${taskId} FOR UPDATE)`;
}

function executionIdentity(execution: PrivateQuestionExecution) {
  return JSON.stringify({
    task: { atespace: execution.task.atespace, name: execution.task.name },
    executionId: execution.executionId, requestHash: execution.requestHash,
  });
}

function endedExecution(identity: string, success: boolean) {
  return Prisma.sql`t."runnerExecutionJson" @> ${JSON.stringify({
    backend: "ax", phase: "exited", ...(success ? { exitCode: 0 } : {}), execution: JSON.parse(identity),
  })}::jsonb`;
}

function validDockerLaunch(launch: DockerPrivateQuestionLaunch) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(launch.credentialId) && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(launch.model);
}

export function postgresPrivateQuestionTasks(db: Pick<PrismaClient, "$transaction" | "$queryRaw" | "$executeRaw">): PrivateReviewQuestionTask & {
  create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date, route?: PrivateQuestionRoute):
    Promise<{ questionId: string; taskId: string } | undefined>;
  createDocker(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date,
    route: PrivateQuestionRoute, launch: DockerPrivateQuestionLaunch): Promise<{ questionId: string; taskId: string } | undefined>;
  createAxApiKey(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date,
    route: PrivateQuestionRoute, launch: DockerPrivateQuestionLaunch): Promise<{ questionId: string; taskId: string } | undefined>;
  readPendingDockerAdmission(taskId: string): Promise<DockerPrivateQuestionAdmission | undefined>;
  readClaimedDockerQuestion(scope: DockerQuestionScope): Promise<PrivateReviewQuestionPromptInput | undefined>;
  failUnusableDockerAdmission(admission: DockerPrivateQuestionAdmission): Promise<void>;
  claimPendingDockerAdmission(admission: DockerPrivateQuestionAdmission, runOwner: string, claimUntil: Date, runtimeId?: string): Promise<boolean>;
} {
  async function create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date,
    route?: PrivateQuestionRoute, keyed?: { backend: "ax" | "docker"; launch: DockerPrivateQuestionLaunch }) {
    if (keyed && (!route || !validDockerLaunch(keyed.launch))) return;
    const payload = JSON.stringify(keyed ? {
      runnerRoute: keyed.backend,
      providerResolved: {
        ...(keyed.backend === "docker" && keyed.launch.oauth
          ? { actual: "native", nativeMethod: "oauth" }
          : { actual: "custom", gateway: "codex-apikey", nativeMethod: "apiKey" }),
        model: keyed.launch.model, credentialId: keyed.launch.credentialId,
      },
    } : { runnerRoute: "ax" });
    if (route && (route.project.id !== selection.projectId || route.mergeRequest.iid !== selection.iid ||
        !route.project.pathWithNamespace || !route.mergeRequest.sourceBranch || !route.mergeRequest.targetBranch)) return;
    const fork = route?.mergeRequest.sourceProject;
    return db.$transaction(async tx => {
      const created = await postgresReviewViewQuestions(tx).create(scope, requestId, selection, question, expiresAt);
      if (!created) return;
      const [row] = await tx.$queryRaw<Array<{ taskId: string | null; matches: boolean | null }>>(Prisma.sql`
        SELECT q."taskId", CASE WHEN ${Boolean(keyed)} THEN t."payloadJson" @> ${payload}::jsonb
          ELSE t.id IS NOT NULL AND ${axQuestionRoute} END AS matches
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
        LEFT JOIN "Task" t ON ${binding}
        WHERE q.id = ${created.id} AND q."gitlabUserId" = ${scope.gitlabUserId}
          AND v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId}
          AND ${currentBinding} AND (NOT ${Boolean(keyed)} OR ${newestReadyView})
        FOR UPDATE OF q`);
      if (!row) throw new QuestionProducerUnavailable();
      if (row.taskId) {
        if (!row.matches) throw new ReviewViewQuestionConflictError("requestId is already bound to a different execution");
        return { questionId: created.id, taskId: row.taskId };
      }
      const taskId = randomUUID();
      const count = await tx.$executeRaw(Prisma.sql`
        INSERT INTO "Task" (id, "privateReviewQuestion", trigger, agent, "projectId", "projectPath",
          "projectDefaultBranch", "mergeRequestIid", "sourceBranch", "targetBranch",
          "sourceProjectId", "sourceProjectPath", "sourceProjectWebUrl", "sourceProjectDefaultBranch",
          generation, "headSha", "dedupeKey", "groupKey", "payloadJson")
        SELECT ${taskId}, true, 'SESSION_ASK', 'codex', v."projectId", COALESCE(source."projectPath", ${route?.project.pathWithNamespace ?? null}),
          COALESCE(source."projectDefaultBranch", ${route?.project.defaultBranch ?? null}), v."mergeRequestIid",
          COALESCE(source."sourceBranch", ${route?.mergeRequest.sourceBranch ?? null}),
          COALESCE(source."targetBranch", ${route?.mergeRequest.targetBranch ?? null}),
          COALESCE(source."sourceProjectId", ${fork?.id ?? null}), COALESCE(source."sourceProjectPath", ${fork?.pathWithNamespace ?? null}),
          COALESCE(source."sourceProjectWebUrl", ${fork?.webUrl ?? null}), COALESCE(source."sourceProjectDefaultBranch", ${fork?.defaultBranch ?? null}),
          q.generation, q."headSha", ${`private-question:${created.id}`}, ${`task:${taskId}`}, ${payload}::jsonb
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          LEFT JOIN "Task" source ON source.id = v."viewTaskId" AND source."projectId" = v."projectId"
            AND source."mergeRequestIid" = v."mergeRequestIid" AND source."headSha" = v."headSha" AND NOT source."privateReviewQuestion"
        WHERE q.id = ${created.id} AND ${currentBinding}
          AND (NOT ${Boolean(keyed)} OR ${newestReadyView})
          AND (source.id IS NOT NULL OR ${Boolean(route)})`);
      if (count !== 1) throw new QuestionProducerUnavailable();
      await tx.$executeRaw(Prisma.sql`
        UPDATE "ReviewViewQuestion" SET "taskId" = ${taskId} WHERE id = ${created.id}`);
      return { questionId: created.id, taskId };
    }).catch(error => {
      if (!(error instanceof QuestionProducerUnavailable)) throw error;
      return undefined;
    });
  }
  return {
    create: (scope, requestId, selection, question, expiresAt, route) =>
      create(scope, requestId, selection, question, expiresAt, route),
    createDocker: (scope, requestId, selection, question, expiresAt, route, launch) =>
      create(scope, requestId, selection, question, expiresAt, route, { backend: "docker", launch }),
    createAxApiKey: (scope, requestId, selection, question, expiresAt, route, launch) =>
      create(scope, requestId, selection, question, expiresAt, route, { backend: "ax", launch }),
    async readPendingDockerAdmission(taskId) {
      const [row] = await db.$queryRaw<Array<Omit<DockerPrivateQuestionAdmission, "oauth"> & { oauth: boolean }>>(Prisma.sql`
        SELECT t.id AS "taskId", q.id AS "questionId", q."gitlabUserId", q.selection,
          t."payloadJson"#>>'{providerResolved,credentialId}' AS "credentialId",
          t."payloadJson"#>>'{providerResolved,model}' AS model,
          t."payloadJson"#>>'{providerResolved,nativeMethod}' = 'oauth' AS oauth
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId" JOIN "Task" t ON t.id = q."taskId"
        WHERE t.id = ${taskId} AND ${pendingDockerBinding}`);
      if (!row) return;
      const { oauth, ...launch } = row;
      const admission: DockerPrivateQuestionAdmission = oauth ? { ...launch, oauth: true } : launch;
      return validDockerLaunch(admission) ? admission : undefined;
    },
    async readClaimedDockerQuestion(scope) {
      const [row] = await db.$queryRaw<PrivateReviewQuestionPromptInput[]>(Prisma.sql`
        SELECT q.question, q."projectPromptSnapshot" FROM "ReviewViewQuestion" q, "ReviewView" v, "Task" t
        WHERE ${dockerScope(scope)} AND ${newestReadyView} AND ${dockerTokensReleased}
          AND q."stagedExecution" IS NULL AND q."stagedAnswer" IS NULL`);
      return row;
    },
    async failUnusableDockerAdmission(admission) {
      await db.$executeRaw(Prisma.sql`
        WITH stopped AS (
          UPDATE "Task" t SET status = 'FAILED', "completedAt" = clock_timestamp() AT TIME ZONE 'UTC'
          FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          WHERE t.id = ${admission.taskId} AND q.id = ${admission.questionId}
            AND q."gitlabUserId" = ${admission.gitlabUserId} AND q.selection = ${JSON.stringify(admission.selection)}::jsonb
            AND t."payloadJson"#>>'{providerResolved,credentialId}' = ${admission.credentialId}
            AND t."payloadJson"#>>'{providerResolved,model}' = ${admission.model}
            AND t."payloadJson"#>>'{providerResolved,nativeMethod}' = ${admission.oauth ? "oauth" : "apiKey"}
            AND ${pendingDockerBinding}
            AND NOT EXISTS (SELECT 1 FROM "AgentCredential" c WHERE c.id = ${admission.credentialId}
              AND c."ownerGitlabUserId" = q."gitlabUserId" AND c.agent = 'codex'
              AND c.method::text = ${admission.oauth ? "oauth" : "apikey"} AND c."disabledReason" IS NULL)
          RETURNING q.id
        )
        UPDATE "ReviewViewQuestion" q SET status = 'FAILED' FROM stopped WHERE q.id = stopped.id`);
    },
    async claimPendingDockerAdmission(admission, runOwner, claimUntil, runtimeId) {
      if (!runOwner || !validDockerLaunch(admission) || !Number.isFinite(claimUntil.getTime())) return false;
      return (await db.$executeRaw(Prisma.sql`
        WITH credential AS MATERIALIZED (
          SELECT id, "ownerGitlabUserId" FROM "AgentCredential"
          WHERE id = ${admission.credentialId} AND agent = 'codex'
            AND method::text = ${admission.oauth ? "oauth" : "apikey"} AND "disabledReason" IS NULL
          FOR SHARE
        )
        UPDATE "Task" t SET status = 'RUNNING', "runOwner" = ${runOwner},
          "payloadJson" = t."payloadJson" || jsonb_build_object('privateDockerRuntimeId', ${runtimeId ?? null}::text),
          "runClaimUntil" = ${claimUntil}, "startedAt" = clock_timestamp() AT TIME ZONE 'UTC', "workerPhase" = 'PREPARING'
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          JOIN credential c ON c."ownerGitlabUserId" = q."gitlabUserId"
        WHERE t.id = ${admission.taskId} AND q.id = ${admission.questionId}
          AND q."gitlabUserId" = ${admission.gitlabUserId} AND q.selection = ${JSON.stringify(admission.selection)}::jsonb
          AND t."payloadJson"#>>'{providerResolved,credentialId}' = c.id
          AND t."payloadJson"#>>'{providerResolved,model}' = ${admission.model}
          AND t."payloadJson"#>>'{providerResolved,nativeMethod}' = ${admission.oauth ? "oauth" : "apiKey"}
          AND ${pendingDockerBinding}
          AND (t."processAfter" IS NULL OR t."processAfter" <= (clock_timestamp() AT TIME ZONE 'UTC'))
          AND ${claimUntil} > (clock_timestamp() AT TIME ZONE 'UTC')`)) === 1;
    },
    async load(taskId, runOwner) {
      const [row] = await db.$queryRaw<Array<PrivateReviewQuestionPromptInput & {
        questionId: string; gitlabUserId: number; selection: ReviewViewAskSelection;
        stagedExecution: PrivateQuestionExecution | null;
      }>>(Prisma.sql`
        SELECT q.id AS "questionId", q."gitlabUserId", q.question, q."projectPromptSnapshot", q.selection, q."stagedExecution"
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId" JOIN "Task" t ON t.id = q."taskId"
        WHERE ${claimed(taskId, runOwner)} AND ${currentBinding} AND ${axQuestionRoute} AND q.status = 'PENDING'`);
      return row;
    },
    async stage(taskId, runOwner, execution, answer) {
      const text = answer.trim();
      if (!text || text.length > 24_000) return false;
      const identity = executionIdentity(execution);
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(taskId)}
        UPDATE "ReviewViewQuestion" q
        SET "stagedAnswer" = ${text}, "stagedExecution" = ${identity}::jsonb
        FROM "ReviewView" v, t WHERE ${claimed(taskId, runOwner)}
          AND q.status = 'PENDING' AND ${currentBinding} AND ${axQuestionRoute} AND ${endedExecution(identity, true)}
          AND (q."stagedExecution" IS NULL OR
            (q."stagedExecution" = ${identity}::jsonb AND q."stagedAnswer" = ${text}))`)) === 1;
    },
    async settle(taskId, runOwner, execution) {
      const identity = executionIdentity(execution);
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(taskId)}, finished AS (
        UPDATE "ReviewViewQuestion" q
        SET status = 'COMPLETED', answer = q."stagedAnswer", "stagedAnswer" = NULL, "stagedExecution" = NULL
        FROM "ReviewView" v, t WHERE ${claimed(taskId, runOwner)}
          AND q.status = 'PENDING' AND ${currentBinding} AND ${axQuestionRoute} AND q."stagedExecution" = ${identity}::jsonb AND ${endedExecution(identity, true)}
          AND (t."payloadJson"#>'{axNativeResult,agentResult,execution}') @> ${identity}::jsonb
          AND ${credentialReleased} RETURNING q."taskId")
        UPDATE "Task" task SET status = 'COMPLETED', "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL
        FROM finished WHERE task.id = finished."taskId"`)) === 1;
    },
    async fail(taskId, runOwner, outcome) {
      const identity = "execution" in outcome ? executionIdentity(outcome.execution) : undefined;
      const evidence = identity ? Prisma.sql`${endedExecution(identity, false)}
        AND (t."payloadJson"#>'{axNativeResult,agentResult,execution}') @> ${identity}::jsonb`
        : Prisma.sql`(t."runnerExecutionJson" IS NULL OR t."runnerExecutionJson"->>'phase' = 'prepared'
          OR (t."runnerExecutionJson"->>'phase' = 'exited'
            AND starts_with(t."runnerExecutionJson"#>>'{execution,executionId}', ${AX_WORKSPACE_EXECUTION_PREFIX})))`;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(taskId)}, finished AS (
        UPDATE "ReviewViewQuestion" q SET status = 'FAILED', "stagedAnswer" = NULL, "stagedExecution" = NULL
        FROM "ReviewView" v, t WHERE ${claimed(taskId, runOwner)}
          AND q.status = 'PENDING' AND ${axQuestionRoute} AND ${credentialReleased} AND ${evidence} RETURNING q."taskId")
        UPDATE "Task" task SET status = 'FAILED', "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL
        FROM finished WHERE task.id = finished."taskId"`)) === 1;
    },
  };
}

interface AxPrivateQuestionGrant {
  runOwner: string;
  fingerprint: string;
  promptSha256: string;
  execution: PrivateQuestionExecution;
}

interface AxPrivateQuestionResponsesBinding extends PrivateReviewQuestionPromptInput {
  questionId: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
  credentialId: string;
  model: string;
  grant: AxPrivateQuestionGrant & { consumed: false };
}

/** An AX Guest receives a single-use grant for its current private question.
 * The fingerprint and input digest are kept on the task; question text stays
 * in the owner-visible question row. */
export function postgresAxPrivateQuestionGrants(db: Pick<PrismaClient, "$executeRaw" | "$queryRaw">) {
  const apiKeyRoute = Prisma.sql`${axQuestionRoute} AND t."payloadJson" @>
    '{"providerResolved":{"actual":"custom","gateway":"codex-apikey","nativeMethod":"apiKey"}}'::jsonb`;
  const pending = Prisma.sql`${binding} AND ${currentBinding} AND ${newestReadyView}
    AND ${apiKeyRoute} AND q.status = 'PENDING' AND q."stagedExecution" IS NULL
    AND t.status = 'RUNNING' AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`;
  const stored = Prisma.sql`t."payloadJson"->'privateAxResponsesGrant'`;

  function eligible(taskId: string, fingerprint: string) {
    return Prisma.sql`t.id = ${taskId} AND ${pending}
      AND ${stored}->>'fingerprint' = ${fingerprint}
      AND ${stored}->>'runOwner' = t."runOwner"
      AND ${stored}->'consumed' = 'false'::jsonb
      AND t."runnerExecutionJson"->>'backend' = 'ax'
      AND t."runnerExecutionJson"->>'phase' IN ('starting', 'running', 'unconfirmed')
      AND (t."runnerExecutionJson"->'execution') @> (${stored}->'execution')`;
  }

  return {
    async issue(taskId: string, questionId: string, grant: AxPrivateQuestionGrant) {
      const issued = JSON.stringify({ ...grant, consumed: false });
      // Workspace preparation may leave its own completed checkpoint. Only
      // the question's first launch can acquire a new grant.
      return (await db.$executeRaw(Prisma.sql`
        UPDATE "Task" t SET "payloadJson" = t."payloadJson" ||
          jsonb_build_object('privateAxResponsesGrant', ${issued}::jsonb)
        FROM "ReviewViewQuestion" q, "ReviewView" v
        WHERE t.id = ${taskId} AND q.id = ${questionId} AND t."runOwner" = ${grant.runOwner}
          AND ${pending} AND (t."runnerExecutionJson" IS NULL OR
            (t."runnerExecutionJson"->>'phase' = 'exited' AND
              starts_with(t."runnerExecutionJson"#>>'{execution,executionId}', ${AX_WORKSPACE_EXECUTION_PREFIX})))
          AND (${stored} IS NULL OR (${stored}->>'runOwner' <> t."runOwner" AND ${stored}->'consumed' = 'false'::jsonb))`
      )) === 1;
    },
    async load(taskId: string, fingerprint: string) {
      const [row] = await db.$queryRaw<AxPrivateQuestionResponsesBinding[]>(Prisma.sql`
        SELECT q.id AS "questionId", q."gitlabUserId", q.question, q."projectPromptSnapshot", q.selection,
          t."payloadJson"#>>'{providerResolved,credentialId}' AS "credentialId",
          t."payloadJson"#>>'{providerResolved,model}' AS model, ${stored} AS grant
        FROM "ReviewViewQuestion" q, "ReviewView" v, "Task" t WHERE ${eligible(taskId, fingerprint)}`);
      return row;
    },
    async consume(taskId: string, expected: AxPrivateQuestionResponsesBinding) {
      const { grant, questionId, gitlabUserId, selection, credentialId, model, question } = expected;
      return (await db.$executeRaw(Prisma.sql`
        UPDATE "Task" t SET "payloadJson" = jsonb_set(t."payloadJson", '{privateAxResponsesGrant,consumed}', 'true')
        FROM "ReviewViewQuestion" q, "ReviewView" v
        WHERE ${eligible(taskId, grant.fingerprint)} AND q.id = ${questionId}
          AND q."gitlabUserId" = ${gitlabUserId} AND q.selection = ${JSON.stringify(selection)}::jsonb
          AND q.question = ${question} AND q."projectPromptSnapshot" IS NOT DISTINCT FROM ${expected.projectPromptSnapshot ?? null}
          AND ${stored} = ${JSON.stringify(grant)}::jsonb
          AND t."payloadJson"#>>'{providerResolved,credentialId}' = ${credentialId}
          AND t."payloadJson"#>>'{providerResolved,model}' = ${model}`)) === 1;
    },
  };
}

// Kept in the private question row: a generic Task must never contain the
// rendered question, output, or an AX-shaped substitute for a Docker receipt.
export interface DockerQuestionScope {
  taskId: string;
  runOwner: string;
  questionId: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
}

type DockerQuestionReceipt = DockerPrivateEvidenceResult["receipt"];
type DockerQuestionIdentity = DockerPrivateEvidenceIdentity;

function dockerIdentity(execution: DockerQuestionIdentity, scope: DockerQuestionScope) {
  if (execution.backend !== "docker" || execution.taskId !== scope.taskId ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(execution.attemptId) ||
      !/^[a-f0-9]{64}$/.test(execution.inputSha256) || !/^sha256:[a-f0-9]{64}$/.test(execution.imageId) ||
      !/^[a-f0-9]{64}$/.test(execution.containerId)) return;
  const { backend, taskId, attemptId, inputSha256, imageId, containerId } = execution;
  return { backend, taskId, attemptId, inputSha256, imageId, containerId, runOwner: scope.runOwner };
}

function dockerScope(scope: DockerQuestionScope) {
  return Prisma.sql`${claimed(scope.taskId, scope.runOwner)} AND ${currentBinding}
    AND q.id = ${scope.questionId} AND q."gitlabUserId" = ${scope.gitlabUserId}
    AND q.selection = ${JSON.stringify(scope.selection)}::jsonb AND q.status = 'PENDING'
    AND t."payloadJson"->>'runnerRoute' = 'docker' AND t."runnerExecutionJson" IS NULL
    AND ${credentialReleased}`;
}

const dockerTokensReleased = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "ProxyTaskToken" token WHERE token."taskId" = t.id AND token."revokedAt" IS NULL
    AND token."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))`;

function claimedDockerExecution(identity: NonNullable<ReturnType<typeof dockerIdentity>>) {
  return JSON.stringify({ ...identity, phase: "claimed" });
}

const releasedResponsesGrant = Prisma.sql`NOT (q."stagedExecution" ? 'responsesGrant')
  OR q."stagedExecution"->'responsesGrant'->'revoked' = 'true'::jsonb
  OR (q."stagedExecution"#>>'{responsesGrant,expiresAt}')::bigint <= floor(extract(epoch FROM clock_timestamp()))`;

/** Stores only an opaque grant fingerprint on the exact claimed execution. */
export function postgresDockerPrivateQuestionGrants(
  db: Pick<PrismaClient, "$queryRaw" | "$executeRaw">,
) {
  function match(scope: DockerQuestionScope, execution: DockerQuestionIdentity) {
    const identity = dockerIdentity(execution, scope);
    if (!identity) return;
    return Prisma.sql`q."stagedExecution" - 'responsesGrant' = ${claimedDockerExecution(identity)}::jsonb`;
  }
  return {
    async load(scope: DockerQuestionScope, execution: DockerQuestionIdentity, fingerprint?: string) {
      const condition = match(scope, execution);
      if (!condition) return;
      const grant = fingerprint === undefined ? Prisma.empty : Prisma.sql`
        AND q."stagedExecution"#>>'{responsesGrant,fingerprint}' = ${fingerprint}
        AND q."stagedExecution"#>'{responsesGrant,revoked}' = 'false'::jsonb
        AND (q."stagedExecution"#>>'{responsesGrant,expiresAt}')::bigint > floor(extract(epoch FROM clock_timestamp()))`;
      const [row] = await db.$queryRaw<PrivateReviewQuestionPromptInput[]>(Prisma.sql`
        SELECT q.question, q."projectPromptSnapshot" FROM "ReviewViewQuestion" q, "ReviewView" v, "Task" t
        WHERE ${dockerScope(scope)} AND ${dockerTokensReleased} AND ${condition} ${grant}`);
      return row;
    },
    async issue(scope: DockerQuestionScope, execution: DockerQuestionIdentity, fingerprint: string) {
      const condition = match(scope, execution);
      if (!condition || !/^[a-f0-9]{64}$/.test(fingerprint)) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q SET "stagedExecution" = q."stagedExecution" ||
          jsonb_build_object('responsesGrant', jsonb_build_object(
            'fingerprint', ${fingerprint}::text, 'revoked', false,
            'expiresAt', floor(extract(epoch FROM clock_timestamp()))::bigint + 150))
        FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased} AND ${condition}
          AND NOT (q."stagedExecution" ? 'responsesGrant')`)) === 1;
    },
    async revoke(scope: DockerQuestionScope, execution: DockerQuestionIdentity, fingerprint: string) {
      const condition = match(scope, execution);
      if (!condition) return false;
      // Revocation remains effective after claim expiry or MR changes.
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q SET "stagedExecution" =
          jsonb_set(q."stagedExecution", '{responsesGrant,revoked}', 'true'::jsonb)
        FROM t WHERE q."taskId" = t.id AND t."privateReviewQuestion"
          AND q.id = ${scope.questionId} AND q."gitlabUserId" = ${scope.gitlabUserId}
          AND ${condition} AND q."stagedExecution"#>>'{responsesGrant,fingerprint}' = ${fingerprint}`)) === 1;
    },
  };
}

function dockerCompletion(identity: ReturnType<typeof dockerIdentity>, receipt: DockerQuestionReceipt) {
  return identity && receipt.exitCode === 0 && receipt.removed === true
    ? { ...identity, exitCode: 0, removed: true, phase: "exited" }
    : undefined;
}

/** Only internal execution code may supply receipts obtained from the runner.
 * Create an inert container, bind it with claim(), then start only if claim()
 * returned true. A lost claim reply is not evidence that it is safe to start. */
export function postgresDockerPrivateQuestionReceipts(db: Pick<PrismaClient, "$executeRaw" | "$queryRaw">) {
  const expired = (taskId: string, runOwner: string, runtimeId: string) => Prisma.sql`t.id = ${taskId} AND t.status = 'RUNNING'
    AND t."runOwner" = ${runOwner} AND t."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')
    AND ${binding} AND t."payloadJson"->>'runnerRoute' = 'docker' AND t."runnerExecutionJson" IS NULL
    AND t."payloadJson"->>'privateDockerRuntimeId' = ${runtimeId}
    AND q.status = 'PENDING' AND ${credentialReleased} AND ${dockerTokensReleased}
    AND (q."stagedExecution" IS NULL OR (${releasedResponsesGrant}))`;
  return {
    async readExpired(taskId: string, runOwner: string, runtimeId: string) {
      const [row] = await db.$queryRaw<Array<{ execution: (DockerQuestionIdentity & { runOwner: string }) | null }>>(Prisma.sql`
        SELECT q."stagedExecution" AS execution FROM "Task" t
        JOIN "ReviewViewQuestion" q ON q."taskId" = t.id JOIN "ReviewView" v ON v.id = q."viewId"
        WHERE ${expired(taskId, runOwner, runtimeId)}`);
      return row;
    },
    async finishExpired(taskId: string, runOwner: string, runtimeId: string, execution: unknown) {
      const publish = Prisma.sql`${currentBinding} AND q."stagedAnswer" IS NOT NULL
        AND q."stagedExecution" @> '{"phase":"exited","removed":true,"exitCode":0}'::jsonb`;
      const [row] = await db.$queryRaw<Array<{ status: "COMPLETED" | "FAILED" }>>(Prisma.sql`
        ${lockedTask(taskId)}, finished AS (
          UPDATE "ReviewViewQuestion" q
          SET status = CASE WHEN ${publish} THEN 'COMPLETED' ELSE 'FAILED' END,
            answer = CASE WHEN ${publish} THEN q."stagedAnswer" ELSE NULL END,
            "stagedAnswer" = NULL, "stagedExecution" = NULL
          FROM "ReviewView" v, t WHERE ${expired(taskId, runOwner, runtimeId)}
          AND q."stagedExecution" IS NOT DISTINCT FROM ${execution === null ? null : JSON.stringify(execution)}::jsonb
          RETURNING q."taskId", q.status
        )
        UPDATE "Task" task SET status = finished.status::"TaskStatus", "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL FROM finished
        WHERE task.id = finished."taskId" RETURNING task.status`);
      return row?.status;
    },
    async claim(scope: DockerQuestionScope, execution: DockerQuestionIdentity): Promise<boolean> {
      const identity = dockerIdentity(execution, scope);
      if (!identity) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q SET "stagedExecution" = ${JSON.stringify({ ...identity, phase: "claimed" })}::jsonb
        FROM "ReviewView" v, t WHERE ${dockerScope(scope)}
          AND q."stagedExecution" IS NULL AND q."stagedAnswer" IS NULL`)) === 1;
    },
    async stage(scope: DockerQuestionScope, receipt: DockerQuestionReceipt, answer: string): Promise<boolean> {
      const identity = dockerIdentity(receipt, scope);
      const completion = dockerCompletion(identity, receipt);
      const text = answer.trim();
      if (!completion || !identity || !text || text.length > 24_000) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q
        SET "stagedAnswer" = ${text}, "stagedExecution" = ${JSON.stringify(completion)}::jsonb
        FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased}
          AND ((q."stagedExecution" - 'responsesGrant' = ${claimedDockerExecution(identity)}::jsonb
            AND (${releasedResponsesGrant}) AND q."stagedAnswer" IS NULL)
            OR (q."stagedExecution" = ${JSON.stringify(completion)}::jsonb AND q."stagedAnswer" = ${text}))`)) === 1;
    },
    async fail(scope: DockerQuestionScope, receipt: DockerPrivateEvidenceFailureReceipt): Promise<boolean> {
      const identity = dockerIdentity(receipt, scope);
      if (!identity || receipt.outcome !== "failed" || receipt.removed !== true) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}, failed AS (
          UPDATE "ReviewViewQuestion" q
          SET status = 'FAILED', "stagedAnswer" = NULL, "stagedExecution" = NULL
          FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased}
            AND q."stagedExecution" - 'responsesGrant' = ${claimedDockerExecution(identity)}::jsonb AND (${releasedResponsesGrant})
          RETURNING q."taskId")
        UPDATE "Task" task SET status = 'FAILED', "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL
        FROM failed WHERE task.id = failed."taskId"`)) === 1;
    },
    async settle(scope: DockerQuestionScope, receipt: DockerQuestionReceipt): Promise<boolean> {
      const completion = dockerCompletion(dockerIdentity(receipt, scope), receipt);
      if (!completion) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}, finished AS (
          UPDATE "ReviewViewQuestion" q
          SET status = 'COMPLETED', answer = q."stagedAnswer", "stagedAnswer" = NULL, "stagedExecution" = NULL
          FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased}
            AND q."stagedExecution" = ${JSON.stringify(completion)}::jsonb AND q."stagedAnswer" IS NOT NULL
          RETURNING q."taskId")
        UPDATE "Task" task SET status = 'COMPLETED', "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL
        FROM finished WHERE task.id = finished."taskId"`)) === 1;
    },
  };
}
