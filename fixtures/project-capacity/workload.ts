// Shared synthetic adapters for the queue comparison and retention overlap.
// Importing this file does not start a queue, connect to a database or install request stubs.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../../apps/server/src/config.ts";
import type { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { publicMrQuestionDedupeSuffix } from "../../apps/server/src/review-question/public-task.ts";
import type { CreateTaskInput, TaskStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import type { WorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import type { AgentRunner, RunnerEvents } from "../../packages/runner/src/agent-runner.ts";
import { ENFORCE_FIXTURE_OWNER as owner, enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";

type Backend = "docker" | "substrate";
export type GuestResult = { markdown: string } | { review: { changeSummary: string; comments: never[] } };
export type QuestionReaders = (botUsername: string) => Pick<WorkerPreparationDependencies, "gitlabClient" | "userAuth">;
export interface WorkloadReplica {
  redisUrl: string;
  name: string;
  privateQuestions: WorkerPreparationDependencies["privateQuestions"];
}
export const project = (id: number) => ({ id, pathWithNamespace: "fixture/project-" + id, defaultBranch: "main" });
export const mr = (iid: number) => ({ iid, sourceBranch: "change-" + iid, targetBranch: "main" });
export const triggerActor = { gitlabUserId: owner.id, username: owner.username };
const credentialId = enforceCredentialId("codex");
const message = (id: number) => `What changed in example ${id}?`;

// The native Worker verifies both user and bot reads. No request leaves this process.
export function questionReaders(iid: number, head: string): QuestionReaders {
  const base = "b".repeat(40);
  const details = (projectId: number, number: number) => ({
    id: number, project_id: projectId, iid: number, state: "opened", sha: head,
    source_branch: mr(number).sourceBranch, target_branch: "main",
    diff_refs: { base_sha: base, start_sha: base, head_sha: head },
  });
  const version = { id: 1, merge_request_id: iid, head_commit_sha: head, base_commit_sha: base, start_commit_sha: base,
    state: "collected", diffs: [{ old_path: "sum.js", new_path: "sum.js", diff: "@@ -1 +1 @@\n-return a-b\n+return a+b\n" }] };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://gitlab.example.invalid");
    assert.equal(init?.method ?? "GET", "GET");
    const path = "/api/v4/projects/11";
    if (url.pathname === path) return Response.json({ id: 11, permissions: { project_access: { access_level: 30 } } });
    if (url.pathname === `${path}/merge_requests/${iid}`) return Response.json(details(11, iid));
    const note = Number(url.pathname.split("/").at(-1));
    assert.equal(url.pathname, `${path}/merge_requests/${iid}/notes/${note}`);
    return Response.json({ id: note, author: { id: owner.id }, body: "/ask " + message(note), system: false, internal: false });
  };
  return botUsername => ({
    userAuth: {
      authenticateUserId: async (id: number) => id === owner.id ? { ...owner, scopes: ["read_api"],
        accessToken: "synthetic-read-only", accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() } : undefined,
      hasWriteScope: () => false,
    },
    gitlabClient: {
      createDraftMergeRequest: async () => { throw Error("Unexpected write"); },
      getCurrentUser: async () => ({ id: 90, username: botUsername }),
      getMergeRequest: async (projectId, number) => details(Number(projectId), number),
      getMergeRequestDiscussion: async () => ({ id: "fixture", notes: [{
        id: 99, author: { id: 90 }, project_id: 11, noteable_id: iid, noteable_iid: iid, noteable_type: "MergeRequest",
        body: "Check the arithmetic.", system: false, internal: false,
      }] }),
      listMergeRequestDiffVersions: async () => [version], getMergeRequestDiffVersion: async () => version,
    },
  });
}

export async function publishedQuestions(store: TaskStore, iid: number, headSha: string, native: boolean) {
  const common = { agent: "codex" as const, headSha, generation: 1, triggerActor, project: project(11), mergeRequest: mr(iid) };
  const source = await store.createTask({ ...common, trigger: "SLASH_REVIEW",
    payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId } } });
  await store.updateTask(source.id, { status: "COMPLETED", completedAt: new Date().toISOString(), reportStatus: "REPORTED", reportableGeneration: 1,
    reportableHeadSha: headSha, publishedReviewDiscussions: [{ findingIndex: 0, discussionId: "fixture", noteUrl: "#note_99" }] });
  await store.upsertMergeRequestLifecycle({ projectId: 11, mergeRequestIid: iid, headSha, lastReviewedSha: headSha,
    generation: 1, status: "OPEN", containerId: "", workspacePath: "" });
  const question = (noteId: number): CreateTaskInput => ({
    ...common, trigger: "SESSION_ASK", command: { kind: "ask", message: message(noteId) },
    ...(native ? { dedupeSuffix: publicMrQuestionDedupeSuffix(noteId), payload: { runnerSubstrateReview: true,
      axPublicMrQuestion: { reviewTaskId: source.id, noteId, credentialId, gitlabUserId: owner.id }, providerRequest: { credentialId } } }
      : { verifiedDockerAskNoteId: noteId, dedupeAcrossStatuses: true, payload: { object_kind: "note" } }),
  });
  return { common, question };
}

export async function createWorkload(store: TaskStore, root: string, headSha: string, backend: Backend, capped: boolean,
  execute: (id: string, route: Backend) => Promise<"ask" | void | GuestResult>, questions?: QuestionReaders,
  reporter?: GitLabReporter, replica?: WorkloadReplica) {
  const config = loadConfig({
    GITLAB_URL: "https://gitlab.example.invalid", RUNNER_DOCKER_NETWORK: "none",
    CODEGRAPH_INIT_ENABLED: "0", REVIEW_VIEW_ENABLED: "0", REVIEW_VIEW_HOVER_ENABLED: "0",
    AGENT_AUTH_MANAGER_USERS: owner.username, WORKSPACE_ROOT: join(root, "checkouts"),
    CREDENTIALS_ROOT: join(root, "fixture-auth"), CREDENTIALS_ROOT_HOST: join(root, "fixture-auth"),
    TASK_QUEUE_CONCURRENCY: replica ? "1" : "2", TASK_QUEUE_PROJECT_CONCURRENCY: capped ? "1" : "",
    WORKSPACE_BUSY_RETRY_INITIAL_SECONDS: "1", WORKSPACE_BUSY_RETRY_MAX_SECONDS: "1",
  });
  const queue = createTaskQueue(replica?.redisUrl, { concurrency: config.taskQueueConcurrency, name: replica?.name });
  const review = { changeSummary: "Synthetic review complete", comments: [] };
  const answer = "The example now adds the arguments.";
  const run = async (id: string, route: Backend): Promise<GuestResult> => {
    const output = await execute(id, route);
    if (!output) return { review };
    return output === "ask" ? { markdown: answer } : output;
  };
  const runner = {
    ensurePersistentContainer: async ({ containerName }: { containerName: string }) => containerName,
    executePromptInContainer: async ({ taskId }: { taskId: string }, events: RunnerEvents) => {
      const result = await run(taskId, "docker");
      const text = "markdown" in result ? result.markdown : JSON.stringify(result.review);
      events.onStdout(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n");
      return 0;
    },
  } as unknown as AgentRunner;
  const worker = await createEnforceWorker(store, config, runner, reporter, {
    ...questions?.(config.botUsername),
    ...(replica && { privateQuestions: replica.privateQuestions }),
    enqueueTask: (id, options) => queue.enqueue(id, options),
    workspaceProvider: {
      async prepareMergeRequest(project, mr) {
        const workspacePath = join(config.workspaceRoot, `${project.id}-mr-${mr.iid}`);
        await mkdir(workspacePath, { recursive: true });
        return { headSha, workspacePath };
      },
      prepareIssue: async () => { throw Error("Unexpected Issue"); },
      isWorkspaceDirty: async () => false, discardIssueWorkspace: async () => {},
    },
    substrateReview: backend === "substrate" ? {
      modelProvider: "codex-native-oauth", supports: () => true, requiresInitialReview: task => task.trigger === "SLASH_REVIEW",
      dispatch: async (task, runOwner, prompt, checkClaim) => {
        await prompt();
        await checkClaim();
        assert.equal((await store.getTask(task.id))?.runOwner, runOwner);
        const result = await run(task.id, "substrate");
        if ("markdown" in result) return { status: "answered", targetSha: headSha, markdown: result.markdown };
        return { status: "completed", targetSha: headSha, review: result.review };
      },
    } : undefined,
  });
  return { queue, worker, answer };
}
