import assert from "node:assert/strict";
import type { Task } from "@ci-agent/shared";
import type { AgentRunner } from "@ci-agent/runner";
import { setTimeout as delay } from "node:timers/promises";
import type { AppConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { moduleReviewContext } from "../../apps/server/src/modules/index.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerPreparationDependencies, type WorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import type { startIncrementalGitLab } from "./gitlab.mts";
import { prepareIncrementalIndexInputs, verifyIncrementalDriverUpdate } from "./scenario.mts";

type ReviewUpdate = Parameters<typeof verifyIncrementalDriverUpdate>[0];
type IndexInputs = Parameters<typeof prepareIncrementalIndexInputs>[0];
type PreparedRuntime = { runner: AgentRunner } & (
  { kind: "ax"; ax: NonNullable<WorkerPreparationDependencies["ax"]> } |
  { kind: "docker"; workspaceProvider: NonNullable<WorkerPreparationDependencies["workspaceProvider"]> }
);

interface IncrementalFixtureInput {
  config: AppConfig;
  store: TaskStore;
  gitlabFixture: Awaited<ReturnType<typeof startIncrementalGitLab>>;
  runtime: PreparedRuntime;
  index: Pick<IndexInputs, "checkout" | "exec">;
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
  const { client: gitlab, project, driver, reviewer, firstReviewNote, pushAndExposeHead } = gitlabFixture;
  assert.equal(config.runnerBackend, runtime.kind);
  assert.equal(config.reviewIncremental?.enabled, true);
  const queue = createTaskQueue(config.redisUrl);
  const reporter = new GitLabReporter(gitlab, config.publicBaseUrl);
  const { enqueueTask, enqueueReportRetry } = createWorkerPreparationDependencies({ queue });
  const userAuth = new GitLabUserAuth(config, store);
  const ports = createModulePorts({ config, store, userAuth, gitlabBot: gitlab, enqueue: id => queue.enqueue(id), log: () => {} });
  const reviewContext = moduleReviewContext({ store, config, gitlab: () => gitlab, log: () => {} }, ports);
  const worker = await createEnforceWorker(store, config, runtime.runner, reporter, {
    gitlabClient: gitlab, enqueueTask, enqueueReportRetry, reviewContext,
    ...(runtime.kind === "ax" ? { ax: runtime.ax } : { workspaceProvider: runtime.workspaceProvider }),
  });
  const app = await createEnforceServerApp({ config, store, runner: runtime.runner, queue, gitlabClient: gitlab, userAuth,
    statusReporter: reporter, modulePorts: ports });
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
    let previousReview: Task;
    for (;;) {
      signal.throwIfAborted();
      const task = await store.getTask(taskId);
      assert(task && ["PENDING", "RUNNING", "COMPLETED"].includes(task.status) && task.reportStatus !== "FAILED_FINAL");
      if (task.status === "COMPLETED" && task.reportStatus === "REPORTED") {
        previousReview = task;
        break;
      }
      await delay(250, undefined, { signal });
    }
    assert.equal(previousReview.trigger, "SLASH_REVIEW");
    assert.equal(previousReview.headSha, input.history.h1);
    await gitlabFixture.assertReportedTask(previousReview);
    await prepareIncrementalIndexInputs({
      scenario: input.scenario, projectId: project.id, config, storage: ports.storage,
      history: input.history, ...input.index,
    });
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
    if (runtime.kind === "docker") {
      const closed = await submitWebhook(await gitlabFixture.closeMergeRequest());
      assert.equal(closed.statusCode, 200);
      assert.equal((closed.json() as { status?: string }).status, "lifecycle_closed");
      assert.equal((await store.getMergeRequestLifecycle(project.id, reviewed.mergeRequest!.iid))?.status, "CLOSED");
    }
    return reviewed;
  } finally {
    await worker.shutdown(5_000).catch(() => undefined);
    try { await queue.close(); }
    finally { await app.close(); }
  }
}
