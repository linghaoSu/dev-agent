import assert from "node:assert/strict";
import type { Task } from "@ci-agent/shared";
import type { AgentRunner } from "@ci-agent/runner";
import { setTimeout as delay } from "node:timers/promises";
import type { AppConfig } from "../../apps/server/src/config.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { moduleReviewContext } from "../../apps/server/src/modules/index.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerPreparationDependencies, type WorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import type { startIncrementalGitLab } from "./gitlab.mts";
import { generateConsoleReviewView, signInReviewConsole, verifyConsoleReviewComparison } from "./review-view.mts";
import { assertReviewCanFinish, prepareIncrementalIndexInputs, verifyIncrementalDriverUpdate } from "./scenario.mts";

type ReviewUpdate = Parameters<typeof verifyIncrementalDriverUpdate>[0];
type IndexInputs = Parameters<typeof prepareIncrementalIndexInputs>[0];
type PreparedRuntime = { runner: AgentRunner } & (
  { kind: "ax"; ax: NonNullable<WorkerPreparationDependencies["ax"]> } |
  { kind: "docker" }
);

interface IncrementalFixtureInput {
  config: AppConfig;
  store: TaskStore;
  gitlabFixture: Awaited<ReturnType<typeof startIncrementalGitLab>>;
  runtime: PreparedRuntime;
  index?: Pick<IndexInputs, "checkout" | "exec">;
  assertFirstRun?: (task: Task) => Promise<void>;
  history: ReviewUpdate["history"];
  scenario: ReviewUpdate["scenario"];
  assertObservedRun: ReviewUpdate["assertObservedRun"];
  signal: AbortSignal;
}

/** Compose the actual HTTP, review context, queue and Worker shared by the
 * two existing isolated launchers. The supplied GitLab double serves the
 * real Git repository and needs a new MR for each invocation. */
export async function driveIncrementalReview(input: IncrementalFixtureInput) {
  assert(process.env.GITHUB_ACTIONS === "true");
  const { config, store, runtime, gitlabFixture, signal } = input;
  const consoleConfig = { ...config,
    gitlabOAuthClientId: "fixture-review-console-client", gitlabOAuthClientSecret: "synthetic-review-console-secret",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  };
  const { client: gitlab, project, driver, reviewer, firstReviewNote, pushAndExposeHead } = gitlabFixture;
  assert.equal(config.runnerBackend, runtime.kind);
  assert.equal(config.reviewIncremental?.enabled, true);
  await store.updateProjectSettings(project.id, { reviewViewMode: "on", reviewViewTiming: "on_open" });
  const queue = createTaskQueue(config.redisUrl);
  const reporter = new GitLabReporter(gitlab, config.publicBaseUrl);
  const { enqueueTask, enqueueReportRetry } = createWorkerPreparationDependencies({ queue });
  const userAuth = new GitLabUserAuth(consoleConfig, store);
  const ports = createModulePorts({ config, store, userAuth, gitlabBot: gitlab, enqueue: id => queue.enqueue(id), log: () => {} });
  const reviewContext = moduleReviewContext({ store, config, gitlab: () => gitlab, log: () => {} }, ports);
  const contextProvider = new GitLabContextProvider(gitlab, { botUsername: config.botUsername,
    integrationParamPrefixes: config.integrationParamPrefixes ?? [] });
  const workspaceProvider = new WorkspaceProvider({
    gitlabUrl: config.gitlabUrl, gitlabToken: config.gitlabToken, gitlabUsername: config.botUsername,
    defaultBranch: config.defaultBranch, workspaceRoot: config.workspaceRoot,
  });
  const worker = await createEnforceWorker(store, config, runtime.runner, reporter, {
    contextProvider, gitlabClient: gitlab, enqueueTask, enqueueReportRetry, reviewContext, workspaceProvider,
    ...(runtime.kind === "ax" ? { ax: runtime.ax } : {}),
  });
  const app = await createEnforceServerApp({ config: consoleConfig, store, runner: runtime.runner, queue, gitlabClient: gitlab, userAuth,
    statusReporter: reporter, modulePorts: ports });
  app.log.level = "silent";
  const submitWebhook: ReviewUpdate["submitWebhook"] = payload => app.inject({ method: "POST", url: "/gitlab/webhook",
    headers: {
      "content-type": "application/json",
      ...(config.webhookSecret ? { "x-gitlab-token": config.webhookSecret } : {}),
    },
    payload: JSON.stringify(payload),
  });
  queue.start({ processTask: id => worker.processTask(id), processReportRetry: (id, now) => worker.processReportRetry(id, now) });
  try {
    const initial = await submitWebhook(firstReviewNote);
    assert.equal(initial.statusCode, 200);
    const { status, taskId } = initial.json() as { status?: string; taskId?: string };
    assert(status === "queued" && taskId);
    console.log(`Review fixture queued the first ${runtime.kind} review for ${input.scenario}`);
    let previousReview: Task;
    for (;;) {
      signal.throwIfAborted();
      const task = await store.getTask(taskId);
      assertReviewCanFinish(task, "first-review");
      if (task.status === "COMPLETED" && task.reportStatus === "REPORTED") {
        previousReview = task;
        break;
      }
      await delay(250, undefined, { signal });
    }
    assert.equal(previousReview.trigger, "SLASH_REVIEW");
    assert.equal(previousReview.headSha, input.history.h1);
    const firstContext = await store.getLatestGitLabContextSnapshotForTask(previousReview.id);
    assert(firstContext && "mergeRequest" in firstContext);
    assert.equal(firstContext.mergeRequest.headSha, input.history.h1);
    await gitlabFixture.assertReportedTask(previousReview);
    console.log("Review fixture observed first pinned review writeback");
    if (input.index) {
      await prepareIncrementalIndexInputs({
        scenario: input.scenario, projectId: project.id, config, storage: ports.storage,
        history: input.history, ...input.index,
      });
    } else {
      assert(runtime.kind === "ax");
      const indexes = reviewContext.codeImpact;
      assert(indexes);
      assert.deepEqual(await indexes.snapshot(project.id, input.history.h2, input.history.h1), { ok: false, missing: "head" });
      assert.deepEqual(await indexes.snapshot(project.id, input.history.h1, input.history.h2), { ok: false, missing: "head" });
    }
    const headers = await signInReviewConsole(app, gitlabFixture.origin, config.publicBaseUrl);
    const fromId = await generateConsoleReviewView({ app, store, headers, task: previousReview, signal,
      expectResume: false, trigger: "open" });
    console.log("Signed-in console generated the historical baseline before the driver push");
    await input.assertFirstRun?.(previousReview);
    const reviewed = await verifyIncrementalDriverUpdate({
      ...input, project, driver, reviewer, pushAndExposeHead, previousReview, tasks: store, submitWebhook,
      async assertObservedRun(task, expected) {
        if (runtime.kind === "ax") {
          assert.equal(savedRunnerRoute(task), "ax");
          assert(task.runnerExecution?.backend === "ax" && task.runnerExecution.phase === "exited");
        } else {
          assert.notEqual(savedRunnerRoute(task), "ax");
          assert.equal(task.runnerExecution, undefined);
        }
        // The launcher checks the actual Engine or Actor receipt, prompt scope
        // and cleanup. An application route flag alone is not runtime evidence.
        await input.assertObservedRun(task, expected);
      },
    });
    await gitlabFixture.assertReportedTask(reviewed);
    if (!input.index) {
      const indexes = await reviewContext.codeImpact?.snapshot(project.id, input.history.h2, input.history.h1);
      if (input.scenario === "indexed") {
        assert(indexes?.ok);
        assert(indexes.snapshot.covers("head", input.history.implementation));
        assert(indexes.snapshot.covers("previous", input.history.implementation));
      } else {
        assert.deepEqual(indexes, { ok: false, missing: "head" });
      }
    }
    const toId = await generateConsoleReviewView({ app, store, headers, task: reviewed, signal,
      expectResume: input.scenario === "indexed", trigger: "immediate" });
    await verifyConsoleReviewComparison({ app, headers, from: previousReview, to: reviewed, fromId, toId,
      implementation: input.history.implementation });
    const closed = await submitWebhook(await gitlabFixture.closeMergeRequest());
    assert.equal(closed.statusCode, 200);
    assert.equal((closed.json() as { status?: string }).status, "lifecycle_closed");
    assert.equal((await store.getMergeRequestLifecycle(project.id, reviewed.mergeRequest!.iid))?.status, "CLOSED");
    return reviewed;
  } finally {
    await worker.shutdown(5_000).catch(() => undefined);
    try { await queue.close(); }
    finally { await app.close(); }
  }
}
