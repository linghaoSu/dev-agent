import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { loadConfig } from "../../apps/server/src/config.ts";
import { runnerContextReuseFromPayload } from "../../apps/server/src/context-reuse.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import type { TaskStatus } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "./gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const image = process.env.ISSUE_PLAN_FIXTURE_IMAGE;
assert(image && /^sha256:[a-f0-9]{64}$/.test(image));

const root = await mkdtemp(join(tmpdir(), "docker-issue-plan-"));
const repoRoot = join(root, "git");
const credentialRoot = join(root, "credentials");
await mkdir(repoRoot);
await mkdir(join(credentialRoot, enforceCredentialId("codex")), { recursive: true });
const git = await startIssueGitLab(repoRoot);
const config = loadConfig({
  GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex", RUNNER_BACKEND: "docker",
  RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: "none", CODEGRAPH_INIT_ENABLED: "0",
  BROWSER_ARTIFACT_ROOT: "", // This fixture does not create browser artifacts.
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
  CODEX_EXECUTABLE: "/opt/fixture/fake-codex",
  PLANNOTATOR_EXECUTABLE: "/bin/false", PLANNOTATOR_ARTIFACT_DIR: join(root, "artifacts"),
});
assert.equal(config.runnerDockerNetwork, "none");
const client = new GitLabClient({ baseUrl: git.origin, token: config.gitlabToken });
const store = new InMemoryStore();
const queue = createTaskQueue(undefined);
const runner = new DockerAgentRunner();
const workspaceProvider = new WorkspaceProvider({
  gitlabUrl: git.origin, gitlabToken: config.gitlabToken, gitlabUsername: config.botUsername,
  workspaceRoot: config.workspaceRoot, defaultBranch: "main",
});
const worker = await createEnforceWorker(store, config, runner, undefined, { workspaceProvider, gitlabClient: client });
queue.start(taskId => worker.processTask(taskId));
const app = await createEnforceServerApp({ config, store, queue, runner, gitlabClient: client });
const containers = () => execFileSync("docker", ["ps", "-aq", "--filter", `ancestor=${image}`], { encoding: "utf8" }).trim();
assert.equal(containers(), "");

async function command(note: string, id: number, status: TaskStatus) {
  const result = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: {
    object_kind: "note", event_type: "note", user: { id: 1, username: "fixture" },
    project: { id: 1, path_with_namespace: "synthetic/project", web_url: `${git.origin}/synthetic/project`, default_branch: "main" },
    object_attributes: { id, note },
    issue: { iid: 7, title: "E2E issue retry scenario", description: "Synthetic Issue", state: "opened" },
  } });
  assert.equal(result.statusCode, 200);
  const { status: outcome, taskId } = result.json<{ status: string; taskId: string }>();
  assert.equal(outcome, "queued");
  for (let attempt = 0; attempt < 240; attempt++) {
    const task = await store.getTask(taskId);
    assert(task);
    if (task.status === status) {
      assert.equal(task.headSha, git.head);
      assert(task.workspacePath);
      await assert.rejects(access(task.workspacePath), { code: "ENOENT" });
      assert.equal(containers(), "");
      console.log(`Docker Issue fixture: ${task.trigger} ${status}, workspace and container removed`);
      return task;
    }
    if (task.status !== "RUNNING" && task.status !== "PENDING") {
      console.error((await store.getLogs(task.id)).slice(-12).map(({ stream, message }) => ({ stream, message })));
      throw new Error(`${task.trigger} ended ${task.status} instead of ${status}: ${task.errorMessage ?? "no error detail"}`);
    }
    await sleep(250);
  }
  throw new Error("Docker Issue fixture Task exceeded the terminal wait");
}

try {
  const initial = await command("/plan revise Draft an implementation plan.", 101, "COMPLETED");
  const initialArtifact = await store.getIssuePlanArtifactForTask(initial.id);
  assert(initialArtifact);
  const artifactOnlyLine = `Task: ${initial.id}`;
  assert((await readFile(initialArtifact.sourcePath, "utf8")).split("\n").includes(artifactOnlyLine));
  assert(!(await store.getLogs(initial.id)).some(log => log.message.split("\n").includes(artifactOnlyLine)));
  assert(!git.notes.some(note => note.body.split("\n").includes(artifactOnlyLine)));
  const second = await command("/plan revise Include a rollback step.", 102, "COMPLETED");
  const secondArtifact = await store.getIssuePlanArtifactForTask(second.id);
  assert(secondArtifact && secondArtifact.id !== initialArtifact.id);
  assert.deepEqual(runnerContextReuseFromPayload(second.payload)?.previous?.artifactId, initialArtifact.id);
  assert((await store.getLogs(second.id)).some(log => log.message.includes("issue revision received the prior Markdown")),
    "The second Docker revision received the artifact reference but not the prior Markdown-only line");
  const marker = "# Issue #7 Implementation Plan";
  const markdown = await readFile(secondArtifact.sourcePath, "utf8");
  assert(markdown.startsWith(marker));
  assert.equal(planHash(markdown), secondArtifact.planHash);
  assert(!(await store.getLogs(second.id)).some(log => log.stream === "stdout" && log.message.includes(marker)));

  const failed = await command("/plan approve", 103, "FAILED");
  assert((await store.getLogs(failed.id)).some(log => log.message.includes("issue retry fixture stopped before writeback")));
  assert.deepEqual(git.drafts, []);
  const retry = await command("/plan approve", 104, "COMPLETED");
  assert.notEqual(retry.id, failed.id);
  assert((await store.getLogs(retry.id)).some(log => log.message.includes("issue retry observed a clean workspace")));
  for (const task of [failed, retry]) {
    const approved = (task.payload as { approvedPlan: { artifactId: string; planHash: string; previousTaskId?: string } }).approvedPlan;
    assert.equal(approved.artifactId, secondArtifact.id);
    assert.equal(approved.planHash, secondArtifact.planHash);
    assert.equal(approved.previousTaskId, task.id === retry.id ? failed.id : undefined);
  }
  assert.equal(git.drafts.length, 1);
  const branch = `ci-agent/issue-7-task-${retry.id.slice(0, 8)}`;
  assert.equal(git.drafts[0]?.source_branch, branch);
  assert.match(git.show(branch, "E2E_IMPLEMENTATION.md"), /Generated deterministically by fake-codex/);
  assert.equal((await store.getIssuePlanArtifact(secondArtifact.id))?.draftMergeRequestIid, 1);
  console.log(`Docker Issue fixture completed image=${image} base=${git.head} drafts=1`);
} finally {
  await queue.close();
  await app.close();
  await git.close();
  await rm(root, { recursive: true, force: true });
}
