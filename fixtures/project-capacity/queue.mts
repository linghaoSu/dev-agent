// Real queue, worker, credential gate and PostgreSQL lease. Only the checkout
// and the two external execution adapters are synthetic. No model or GitLab.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { taskForOperatorApi } from "../../apps/server/src/http/operator-api.ts";
import { createRouteAccess } from "../../apps/server/src/http/route-access.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { isPinnedSubstrateReview } from "../../apps/server/src/runner-route.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import type { AgentRunner, RunnerEvents } from "../../packages/runner/src/agent-runner.ts";
import type { Task } from "../../packages/shared/src/types.ts";
import { ENFORCE_FIXTURE_OWNER } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { mixedTraffic, type QuestionReaders } from "./mixed.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const root = process.env.RUNNER_TEMP;
assert(root);
assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/capacity_fixture$/);
const db = new PrismaClient();
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const headSha = "a".repeat(40);
const arrivals = [11, 11, 22, 22];
const duration = (project: number) => project === 11 ? 450 : 20;
const paths = (id: number) => "fixture/project-" + id;
type Backend = "docker" | "substrate";
let iid = 0;

const access = createRouteAccess({ store, config: loadConfig({}), userAuth: {
  enabled: true, hasProjectAccess: async (user, projectId) => user.id === projectId,
} });
const app = Fastify();
app.get<{ Params: { id: string } }>("/task/:id", async (request, reply) => {
  setOauthUser(request, { id: Number(request.headers.viewer) } as AuthenticatedGitLabUser);
  const task = await access.taskForUser(request, reply, request.params.id, 20);
  if (task) return taskForOperatorApi(task);
});

export async function harness(backend: Backend, capped: boolean,
  execute: (id: string, route: Backend) => Promise<"ask" | void>, questions?: QuestionReaders) {
  const config = loadConfig({
    GITLAB_URL: "https://gitlab.example.invalid", RUNNER_DOCKER_NETWORK: "none",
    CODEGRAPH_INIT_ENABLED: "0", REVIEW_VIEW_ENABLED: "0", REVIEW_VIEW_HOVER_ENABLED: "0",
    AGENT_AUTH_MANAGER_USERS: ENFORCE_FIXTURE_OWNER.username, WORKSPACE_ROOT: join(root!, "checkouts"),
    CREDENTIALS_ROOT: join(root!, "fixture-auth"), CREDENTIALS_ROOT_HOST: join(root!, "fixture-auth"),
    TASK_QUEUE_CONCURRENCY: "2", TASK_QUEUE_PROJECT_CONCURRENCY: capped ? "1" : "",
    WORKSPACE_BUSY_RETRY_INITIAL_SECONDS: "1", WORKSPACE_BUSY_RETRY_MAX_SECONDS: "1",
  });
  const queue = createTaskQueue(undefined, { concurrency: config.taskQueueConcurrency });
  const review = { changeSummary: "Synthetic review complete", comments: [] };
  const answer = "The example now adds the arguments.";
  const runner = {
    ensurePersistentContainer: async ({ containerName }: { containerName: string }) => containerName,
    executePromptInContainer: async ({ taskId }: { taskId: string }, events: RunnerEvents) => {
      const text = await execute(taskId, "docker") === "ask" ? answer : JSON.stringify(review);
      events.onStdout(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n");
      return 0;
    },
  } as unknown as AgentRunner;
  const worker = await createEnforceWorker(store, config, runner, undefined, {
    ...questions?.(config.botUsername),
    enqueueTask: (id, options) => queue.enqueue(id, options),
    workspaceProvider: {
      async prepareMergeRequest(_project, mr) {
        const workspacePath = join(config.workspaceRoot, String(mr.iid));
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
        if (await execute(task.id, "substrate") === "ask") return { status: "answered", targetSha: headSha, markdown: answer };
        return { status: "completed", targetSha: headSha, review };
      },
    } : undefined,
  });
  return { queue, worker };
}

async function run(backend: Backend, capped: boolean, round: number) {
  const tasks: Pick<Task, "id" | "project">[] = [];
  const seen = new Set<string>();
  let active = 0, peak = 0;
  const { queue, worker } = await harness(backend, capped, async (id, route) => {
    assert.equal(route, backend);
    const task = tasks.find(item => item.id === id);
    assert(task && !seen.has(id));
    seen.add(id);
    if (task.project.id === 11) peak = Math.max(peak, ++active);
    await sleep(duration(task.project.id));
    if (task.project.id === 11) active--;
  });
  try {
    for (const project of new Set(arrivals)) {
      await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(project) },
        { perAgent: { codex: { model: "gpt-5.5" } } });
    }
    for (const project of arrivals) {
      const { task } = await store.reserveMergeRequestReviewTask({
        project: { id: project, pathWithNamespace: paths(project), defaultBranch: "main" },
        mergeRequest: { iid: ++iid, sourceBranch: "change", targetBranch: "main" },
        agent: "codex", trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff" }, generation: 1, headSha,
        triggerActor: { gitlabUserId: project, username: "fixture-" + project }, payload: { object_kind: "note" },
      });
      assert(task);
      const stored = await store.getTask(task.id);
      assert(stored && stored.project.id === project);
      tasks.push(stored);
      await queue.enqueue(task.id);
    }
    const start = Date.now();
    queue.start(id => worker.processTask(id));
    const deadline = AbortSignal.timeout(20_000);
    const saved = await Promise.all(tasks.map(async task => {
      for (;;) {
        const row = await store.getTask(task.id);
        assert(row);
        if (row.status !== "PENDING" && row.status !== "RUNNING") return row;
        await sleep(40, undefined, { signal: deadline });
      }
    }));
    const waits: number[] = [];
    let failures = 0, exposure = 0;
    for (const row of saved) {
      const project = row.project.id, sibling = project === 11 ? 22 : 11;
      if (row.status !== "COMPLETED" || !seen.has(row.id) || isPinnedSubstrateReview(row) !== (backend === "substrate")) {
        if (!failures && round === 1) console.error("Fixture task failure", {
          backend, capped, status: row.status, phase: row.workerPhase, ran: seen.has(row.id),
          route: isPinnedSubstrateReview(row) ? "substrate" : "docker",
        });
        failures++;
      }
      if (project === 22 && row.startedAt) waits.push(Date.parse(row.startedAt) - start);
      const read = (id: number) => app.inject({ url: "/task/" + row.id, headers: { viewer: String(id) } });
      const own = await read(project);
      const denied = await read(sibling);
      if (own.statusCode !== 200 || own.body.includes(paths(sibling)) || denied.statusCode !== 404 ||
          denied.body.includes(row.id) || denied.body.includes(paths(project))) exposure++;
    }
    return { backend, capped, round, smallWaitMs: waits, peakLargeProject: peak, failures, exposure };
  } finally { await queue.close(); }
}

try {
  const rows: Awaited<ReturnType<typeof run>>[] = [];
  const comparisons = [];
  for (const backend of ["docker", "substrate"] as const) {
    for (let round = 1; round <= 5; round++) {
      for (const capped of round % 2 ? [false, true] : [true, false]) rows.push(await run(backend, capped, round));
    }
    const summary = (capped: boolean) => {
      const group = rows.filter(row => row.backend === backend && row.capped === capped);
      const waits = group.flatMap(row => row.smallWaitMs).sort((a, b) => a - b);
      const p = (quantile: number) => waits[Math.ceil(waits.length * quantile) - 1] ?? null;
      return { samples: waits.length, p50Ms: p(.5), p95Ms: p(.95),
        failureRate: group.reduce((n, row) => n + row.failures, 0) / (group.length * arrivals.length),
        crossProjectViolations: group.reduce((n, row) => n + row.exposure, 0),
        peakLargeProject: Math.max(...group.map(row => row.peakLargeProject)) };
    };
    const before = summary(false), after = summary(true);
    const correct = [before, after].every(result => !result.failureRate && !result.crossProjectViolations && result.samples === 10)
      && before.peakLargeProject === 2 && after.peakLargeProject === 1;
    comparisons.push({ backend, before, after, correct, recommendation:
      correct && after.p50Ms! < before.p50Ms! && after.p95Ms! < before.p95Ms! ? "review-isolated-rollout" : "keep-current" });
  }
  await writeFile(join(root, "capacity", "queue.json"), JSON.stringify({
    execution: "synthetic", store: "postgresql", queue: "in-process", enabledAutomatically: false,
    arrivalDurationsMs: arrivals.map(duration), rows, comparisons,
  }, null, 2));
  console.log(JSON.stringify(comparisons));
  assert(comparisons.every(item => item.correct));
  const mixed = [];
  for (let round = 1; round <= 3; round++) {
    for (const backend of ["docker", "substrate"] as const) {
      mixed.push(await mixedTraffic(store, harness, backend, round, headSha));
    }
  }
  await writeFile(join(root, "capacity", "mixed.json"), JSON.stringify({
    execution: "synthetic", store: "postgresql", queue: "in-process", concurrency: 2, perProject: 1,
    baseline: "no pending or running tasks", rounds: mixed,
  }, null, 2));
} finally {
  await app.close();
  await db.$disconnect();
}
