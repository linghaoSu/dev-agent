import type { PrismaClient } from "@prisma/client";
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import type { DockerPrivateEvidenceIdentity } from "../../packages/runner/src/docker-private-evidence.ts";
import { postgresReviewViewQuestions } from "../../apps/server/src/modules/review-view/ask-store-postgres.ts";
import {
  postgresDockerPrivateQuestionGrants,
  postgresDockerPrivateQuestionReceipts,
  postgresPrivateQuestionTasks,
} from "../../apps/server/src/modules/review-view/question-task-postgres.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { requireSafeTestDatabaseUrl, resetPrismaDatabase } from "../../tests/helpers/test-database.ts";

type FixtureClient = PrismaTaskStoreClient & {
  $disconnect(): Promise<void>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};
const prismaClientModule = "../../apps/server/node_modules/@prisma/client/index.js";

export async function openDockerPrivateQuestionDatabase() {
  const url = requireSafeTestDatabaseUrl();
  const { PrismaClient } = await import(prismaClientModule) as {
    PrismaClient: new (options: { datasources: { db: { url: string } } }) => FixtureClient;
  };
  return new PrismaClient({ datasources: { db: { url } } });
}

export async function prepareDockerPrivateQuestions(anotherProject?: { id: number; pathWithNamespace: string }) {
  if (!anotherProject) await resetPrismaDatabase(requireSafeTestDatabaseUrl());
  const db = await openDockerPrivateQuestionDatabase();
  const replica = await openDockerPrivateQuestionDatabase();
  const close = () => Promise.all([db.$disconnect(), replica.$disconnect()]);
  try {
    const tasks = new PrismaTaskStore(db);
    const primary = postgresDockerPrivateQuestionReceipts(db as Parameters<typeof postgresDockerPrivateQuestionReceipts>[0]);
    const secondary = postgresDockerPrivateQuestionReceipts(replica as Parameters<typeof postgresDockerPrivateQuestionReceipts>[0]);
    const privateTasks = postgresPrivateQuestionTasks(db as unknown as Parameters<typeof postgresPrivateQuestionTasks>[0]);
    const replicaPrivateTasks = postgresPrivateQuestionTasks(replica as unknown as Parameters<typeof postgresPrivateQuestionTasks>[0]);
    const questions = postgresReviewViewQuestions({
      $queryRaw: db.$queryRaw.bind(db), $executeRaw: db.$executeRaw!.bind(db),
    });
    const project = anotherProject ?? { id: 7, pathWithNamespace: "sample/review" };
    const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const mr = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha };
    await tasks.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
    const producer = await tasks.createTask({
      trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest, generation: 1, headSha,
      payload: { providerResolved: { actual: "default", credentialId: "unrelated-review-account", model: "review-model" } },
    });
    const { view } = await tasks.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
    await tasks.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id });
    const viewer = { viewId: view.id, projectId: project.id, gitlabUserId: 31 };
    const selection = {
      viewId: view.id, viewTaskId: producer.id, projectId: project.id, generation: 1, iid: mergeRequest.iid, fileId: "renamed",
      anchor: { hunkId: "hunk", side: "old" as const, line: 12 },
      position: { oldPath: "src/previous.ts", newPath: "src/example.ts", oldLine: 12, baseSha, startSha, headSha },
    };

    return {
      db: db as unknown as PrismaClient, close, primary, secondary, tasks, viewer, questions, privateTasks, replicaPrivateTasks, project, mergeRequest, selection,
      async registerOwnerCredential(gitlabUserId: number) {
        const id = `fixture-credential-${gitlabUserId}`;
        await db.$executeRawUnsafe(`INSERT INTO "AgentCredential"
          (id, agent, method, label, "ownerGitlabUserId", "ownerUsername", "updatedAt")
          VALUES ($1, 'codex', 'apikey', 'synthetic', $2, 'fixture', CURRENT_TIMESTAMP)
          ON CONFLICT (id) DO NOTHING`, id, gitlabUserId);
        await tasks.createCredentialBinding({ credentialId: id, runnerAgent: "codex", targetKind: "project",
          targetRef: String(project.id), boundByUserId: gitlabUserId });
        return id;
      },
      async removeOwnerBinding(gitlabUserId: number) {
        const bindings = await tasks.listCredentialBindingsByCredential(`fixture-credential-${gitlabUserId}`);
        for (const binding of bindings) await tasks.deleteCredentialBinding(binding.id);
      },
      async setOwnerCredentialMethod(gitlabUserId: number, method: string) {
        await db.$executeRawUnsafe('UPDATE "AgentCredential" SET method = $2 WHERE id = $1',
          `fixture-credential-${gitlabUserId}`, method);
      },
      async revokeOwnerCredential(gitlabUserId: number) {
        await db.$executeRawUnsafe(`UPDATE "AgentCredential" SET "disabledReason" = 'manual' WHERE id = $1`,
          `fixture-credential-${gitlabUserId}`);
      },
      async countOwnerRequest(requestId: string, gitlabUserId: number) {
        const [row] = await db.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count
          FROM "ReviewViewQuestion" WHERE "requestId" = ${requestId} AND "gitlabUserId" = ${gitlabUserId}`;
        return row?.count;
      },
      primaryGrants: postgresDockerPrivateQuestionGrants(db as Parameters<typeof postgresDockerPrivateQuestionGrants>[0]),
      secondaryGrants: postgresDockerPrivateQuestionGrants(replica as Parameters<typeof postgresDockerPrivateQuestionGrants>[0]),
      async assertGrantStoredOnlyAsHash(questionId: string, bearer: string) {
        const [row] = await db.$queryRaw<Array<{ stagedExecution: unknown }>>`SELECT "stagedExecution"
          FROM "ReviewViewQuestion" WHERE id = ${questionId}`;
        const saved = JSON.stringify(row?.stagedExecution);
        assert(saved?.includes(createHash("sha256").update(bearer).digest("hex")));
        assert(!saved.includes(bearer));
      },
      async expireGrant(questionId: string) {
        await db.$executeRawUnsafe(`UPDATE "ReviewViewQuestion"
          SET "stagedExecution" = jsonb_set("stagedExecution", '{responsesGrant,expiresAt}', '0'::jsonb)
          WHERE id = $1`, questionId);
      },
      async expireProcessClaim(taskId: string, runOwner: string) {
        assert.equal(await db.$executeRawUnsafe(`UPDATE "Task"
          SET "runClaimUntil" = clock_timestamp() AT TIME ZONE 'UTC' - interval '1 second'
          WHERE id = $1 AND "runOwner" = $2 AND status = 'RUNNING'`, taskId, runOwner), 1);
      },
      async readInterruptedExecution(taskId: string) {
        const [row] = await db.$queryRaw<Array<{
          stagedExecution: DockerPrivateEvidenceIdentity & { runOwner: string; phase: string; removed?: boolean; exitCode?: number };
        }>>`
          SELECT "stagedExecution" FROM "ReviewViewQuestion" WHERE "taskId" = ${taskId}`;
        return row?.stagedExecution;
      },
      async create(runtimeId?: string) {
        const expiresAt = new Date(Date.now() + 120_000);
        const binding = await privateTasks.createDocker(viewer, randomUUID(), selection, "Synthetic private question", expiresAt,
          { project, mergeRequest }, { model: "gpt-6.2-sol", credentialId: "fixture-private-account" });
        if (!binding) throw new Error("Fixture question was not created");
        const runOwner = "fixture-worker";
        await db.$executeRawUnsafe(`
          UPDATE "Task" SET status = 'RUNNING', "runOwner" = $2, "runClaimUntil" = $3,
            "payloadJson" = "payloadJson" || jsonb_build_object('privateDockerRuntimeId', $4::text)
          WHERE id = $1`, binding.taskId, runOwner, expiresAt, runtimeId ?? null);
        return { ...binding, runOwner, gitlabUserId: viewer.gitlabUserId, selection };
      },
      async assertNoTaskContext(taskId: DockerPrivateEvidenceIdentity["taskId"], text: string) {
        const task = await tasks.getTask(taskId);
        if (!task?.privateReviewQuestion || task.runnerExecution || JSON.stringify(task).includes(text) ||
            (await tasks.getLogs(taskId)).length) throw new Error("Private data leaked to the generic task");
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
