import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { loadSubstrateRuntime } from "../../apps/server/src/runtime/substrate/review-runtime.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";

interface ReviewSeed {
  store: TaskStore;
  db: Parameters<typeof loadSubstrateRuntime>[0]["db"];
  credentialsRoot: string;
  targetSha: string;
  gitlabOrigin: string;
}

/** The protected gate reads these fixtures just as it would a completed native review. */
export async function seedNormalSessionReview(input: ReviewSeed) {
  if (!process.env.SMOKE_NONCE || !input.credentialsRoot.startsWith("/tmp/substrate-session-proof-")) {
    throw new Error("The native Session fixture requires its own ephemeral credential directory");
  }
  const { store, db, targetSha } = input;
  const project = { id: 7, pathWithNamespace: "fixture/session" };
  const owner = { id: 7, username: "fixture-owner" };
  const mergeRequest = { iid: 11, sourceBranch: "topic", targetBranch: "main", title: "Synthetic native Session" };
  const bearer = `fixture-access-${randomUUID()}`;
  const credentialId = randomUUID();
  const authPath = join(input.credentialsRoot, credentialId);
  await mkdir(authPath, { recursive: true, mode: 0o700 });
  await writeFile(join(authPath, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", last_refresh: new Date().toISOString(),
    tokens: { access_token: bearer, refresh_token: "fixture-refresh-unused" },
  }), { mode: 0o600 });
  await store.createCredential({ id: credentialId, agent: "codex", method: "oauth", storageDir: credentialId,
    ownerGitlabUserId: owner.id, ownerUsername: owner.username, label: "Synthetic scoped credential", verifiedOk: true });
  await store.createCredentialBinding({ credentialId, targetKind: "project", targetRef: String(project.id),
    boundByUserId: owner.id, runnerAgent: "codex" });
  const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", headSha: targetSha, generation: 1,
    project, mergeRequest, payload: { runnerSubstrateReview: true, providerResolved: {
      actual: "custom", gateway: "codex-native-oauth", model: "gpt-5.4", credentialId, source: "project",
    } } });
  await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1,
    status: "OPEN", headSha: targetSha, containerId: "", workspacePath: "" });
  const runId = randomUUID();
  await db.$transaction(async tx => {
    await tx.substrateReviewReceipt.create({ data: { taskId: task.id, runId, targetSha,
      input: { targetSha, baseSha: targetSha, targetBranch: mergeRequest.targetBranch,
        repositoryUrl: new URL(`/${project.pathWithNamespace}.git`, input.gitlabOrigin).href, prompt: "Synthetic native review" },
      managerKey: "fixture-completed-manager-key", result: { status: "completed", targetSha, review: { comments: [] } },
    } });
    await tx.task.update({ where: { id: task.id }, data: { status: "COMPLETED", startedAt: new Date(), substrateReviewRunId: runId } });
  });
  const completed = await store.getTask(task.id);
  if (completed?.status !== "COMPLETED") throw new Error("Could not seed the completed synthetic review");
  return { task: completed, owner, bearer };
}
