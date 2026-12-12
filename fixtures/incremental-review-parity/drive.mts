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
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import type { startIncrementalGitLab } from "./gitlab.mts";
import { stockOpenCodeModel, stockOpenCodeVersion, type startStockOpenCodeUpstream } from "./opencode.mts";
import { generateConsoleReviewView, signInReviewConsole, verifyConsoleReviewComparison } from "./review-view.mts";
import { assertReviewCanFinish, prepareIncrementalIndexInputs, verifyIncrementalDriverUpdate } from "./scenario.mts";

type ReviewUpdate = Parameters<typeof verifyIncrementalDriverUpdate>[0];
type IndexInputs = Parameters<typeof prepareIncrementalIndexInputs>[0];
type PreparedRuntime = { kind: "docker"; runner: AgentRunner };

interface IncrementalFixtureInput {
  config: AppConfig;
  store: TaskStore;
  gitlabFixture: Awaited<ReturnType<typeof startIncrementalGitLab>>;
  runtime: PreparedRuntime;
  index: Pick<IndexInputs, "checkout" | "exec">;
  assertFirstRun?: (task: Task) => Promise<void>;
  history: ReviewUpdate["history"];
  scenario: ReviewUpdate["scenario"];
  assertObservedRun: ReviewUpdate["assertObservedRun"];
  signal: AbortSignal;
  codegraph?: true;
  opencode?: Awaited<ReturnType<typeof startStockOpenCodeUpstream>>;
}

/** Compose the actual HTTP, review context, queue and Worker in the
 * Docker launcher. The supplied GitLab double serves the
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
  if (input.codegraph || input.opencode) {
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, {
      perAgent: input.opencode ? { opencode: { model: stockOpenCodeModel } } : { codex: { model: "gpt-5.5" } },
    });
  }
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
  });
  const stockReview = input.opencode?.assertReview;
  const app = await createEnforceServerApp({ config: consoleConfig, store, runner: runtime.runner, queue, gitlabClient: gitlab, userAuth,
    statusReporter: reporter, modulePorts: ports });
  app.log.level = "silent";
  const submitTo = (server: typeof app, secret?: string): ReviewUpdate["submitWebhook"] => payload => server.inject({ method: "POST", url: "/gitlab/webhook",
    headers: {
      "content-type": "application/json",
      ...(secret ? { "x-gitlab-token": secret } : {}),
    },
    payload: JSON.stringify(payload),
  });
  const submitWebhook = submitTo(app, config.webhookSecret);
  queue.start({
    async processTask(id) {
      await worker.processTask(id);
    },
    processReportRetry: (id, now) => worker.processReportRetry(id, now),
  });
  const closeReview = async (task: Task) => {
    const closed = await submitWebhook(await gitlabFixture.closeMergeRequest());
    assert.equal(closed.statusCode, 200);
    assert.equal((closed.json() as { status?: string }).status, "lifecycle_closed");
    assert.equal((await store.getMergeRequestLifecycle(project.id, task.mergeRequest!.iid))?.status, "CLOSED");
  };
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
      if (input.opencode && task && (task.status === "BLOCKED_AUTH" || task.status === "FAILED" || task.reportStatus === "FAILED_FINAL")) {
        console.log("Stock OpenCode fixture failure " + JSON.stringify(input.opencode.failureReceipt(task, await store.getLogs(taskId))));
      }
      if (input.codegraph && task?.status === "FAILED") {
        const lines = (await store.getLogs(taskId)).filter(log => log.stream === "stderr" || log.stream === "system")
          .flatMap(log => log.message.split("\n"))
          .filter(line => /codegraph|codex|assertion|\b(?:error|failed|exception)\b|EACCES|ENOENT/i.test(line)).slice(-12);
        const safe = [task.errorMessage ?? "", ...lines].map(line => line
          .replace(/synthetic-[\w.-]+/g, "[fixture value]").replace(/\bBearer\s+[\w.-]+/gi, "Bearer [redacted]").slice(0, 400));
        console.log("Ordinary CodeGraph failure " + JSON.stringify(safe));
      }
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
    const note = await gitlabFixture.assertReportedTask(previousReview);
    if (stockReview) {
      const finding = stockReview(previousReview, await store.getLogs(taskId), note);
      await gitlabFixture.assertReportedFinding(previousReview, finding);
      assert.equal(gitlabFixture.countCompletedReports(taskId), 1);
      console.log(`Stock OpenCode ${stockOpenCodeVersion} on ${runtime.kind} published the structured inline review of ${previousReview.headSha}`);
      await input.assertFirstRun?.(previousReview);
      await closeReview(previousReview);
      return previousReview;
    }
    if (input.codegraph) {
      const logs = (await store.getLogs(taskId)).map(log => log.message).join("\n");
      const receipts = [...logs.matchAll(/ORDINARY_CODEGRAPH_RECEIPT (\{[^\n]+\})/g)];
      assert.equal(receipts.length, 1, "Expected one observed native CodeGraph receipt");
      assert.deepEqual(JSON.parse(receipts[0]![1]!), {
        head: input.history.h1, path: input.history.caller, line: 2, symbol: "makeReceipt",
      });
      await input.assertFirstRun?.(previousReview);
      await closeReview(previousReview);
      return previousReview;
    }
    console.log("Review fixture observed first pinned review writeback");
    await prepareIncrementalIndexInputs({
      scenario: input.scenario, projectId: project.id, config, storage: ports.storage,
      history: input.history, ...input.index,
    });
    const headers = await signInReviewConsole(app, gitlabFixture.origin, config.publicBaseUrl);
    const fromId = await generateConsoleReviewView({ app, store, headers, task: previousReview, signal,
      expectResume: false, trigger: "open" });
    console.log("Signed-in console generated the historical baseline before the driver push");
    await input.assertFirstRun?.(previousReview);
    const reviewed = await verifyIncrementalDriverUpdate({
      ...input, project, driver, reviewer, pushAndExposeHead, previousReview, tasks: store, submitWebhook,
      async assertObservedRun(task, expected) {
        assert.notEqual(savedRunnerRoute(task), "ax");
        assert.equal(task.runnerExecution, undefined);
        // The launcher checks the actual Engine receipt, prompt scope
        // and cleanup. An application route flag alone is not runtime evidence.
        await input.assertObservedRun(task, expected);
      },
    });
    await gitlabFixture.assertReportedTask(reviewed);
    const toId = await generateConsoleReviewView({ app, store, headers, task: reviewed, signal,
      expectResume: input.scenario === "indexed", trigger: "immediate" });
    await verifyConsoleReviewComparison({ app, headers, from: previousReview, to: reviewed, fromId, toId,
      implementation: input.history.implementation });
    if (input.scenario === "missing-head") {
      const reviewSignal = AbortSignal.timeout(150_000);
      assert(reviewed.mergeRequest?.iid);
      assert.equal((await store.getMergeRequestLifecycle(project.id, reviewed.mergeRequest.iid))?.lastReviewedSha, reviewed.headSha);
      const verifyReview = async (submit: ReviewUpdate["submitWebhook"], note: Awaited<ReturnType<typeof gitlabFixture.newReviewNote>>,
        ingress: "signed" | "unsigned") => {
        const response = await submit(note);
        assert.equal(response.statusCode, 200);
        const manual = response.json() as { status?: string; taskId?: string };
        assert(manual.status === "queued" && manual.taskId && manual.taskId !== previousReview.id && manual.taskId !== reviewed.id);
        let completedReview: Task;
        let progress: string | undefined;
        for (;;) {
          reviewSignal.throwIfAborted();
          const task = await store.getTask(manual.taskId);
          if (task?.status === "CANCELLED" && task.errorMessage === "Head SHA already reviewed") {
            assert.fail(`Distinct authorized ${ingress} GitLab /review was cancelled: Head SHA already reviewed`);
          }
          assertReviewCanFinish(task, "updated-review");
          const phase = `${task.status}/${task.workerPhase ?? "idle"}/${task.runnerExecution?.phase ?? "no checkpoint"}/${task.reportStatus ?? "no report"}`;
          if (phase !== progress) {
            progress = phase;
            console.log(`${runtime.kind} ${ingress} same-head review ${phase}`);
          }
          if (task.status === "COMPLETED" && task.reportStatus === "REPORTED") {
            assert.equal(task.trigger, "SLASH_REVIEW");
            assert.equal(task.headSha, reviewed.headSha);
            assert.equal(task.containerId, reviewed.containerId);
            completedReview = task;
            break;
          }
          await delay(250, undefined, { signal: reviewSignal });
        }
        const replay = await submit(note);
        assert.equal(replay.statusCode, 200);
        assert.deepEqual(replay.json(), { status: "completed", taskId: manual.taskId, deduped: true });
        await gitlabFixture.assertReportedTask(completedReview);
        assert.equal(gitlabFixture.countCompletedReports(manual.taskId), 1);
        console.log(`Ordinary ${runtime.kind} GitLab review completed on the same head and reused its ${ingress} note replay`);
      };
      await verifyReview(submitWebhook, await gitlabFixture.newReviewNote(), "signed");
      const unsigned = await createEnforceServerApp({ config: { ...consoleConfig, webhookSecret: undefined }, store,
        runner: runtime.runner, queue, gitlabClient: gitlab, userAuth, statusReporter: reporter, modulePorts: ports });
      unsigned.log.level = "silent";
      try {
        const submit = submitTo(unsigned);
        const note = await gitlabFixture.newReviewNote();
        const assertLegacyCancellation = async (event: typeof note) => {
          const response = await submit(event);
          assert.equal(response.statusCode, 200);
          const id = (response.json() as { taskId?: string }).taskId;
          assert(id);
          for (;;) {
            reviewSignal.throwIfAborted();
            const task = await store.getTask(id);
            if (task?.status === "CANCELLED") {
              assert.equal(task.errorMessage, "Head SHA already reviewed");
              return;
            }
            assert(task?.status === "PENDING" || task?.status === "RUNNING");
            await delay(250, undefined, { signal: reviewSignal });
          }
        };
        await assertLegacyCancellation({ ...note, object_attributes: { ...note.object_attributes, note: "/review different focus" } });
        await assertLegacyCancellation({ ...note, user: { ...note.user, username: "another-fixture-user" } });
        const prior = await submit(firstReviewNote);
        assert.equal(prior.statusCode, 200);
        assert.deepEqual(prior.json(), { status: "completed", taskId: previousReview.id, deduped: true });
        const priorHead = await gitlabFixture.newReviewNote();
        await assertLegacyCancellation({ ...priorHead, merge_request: { ...priorHead.merge_request, last_commit: { id: input.history.h1 } } });
        await verifyReview(submit, note, "unsigned");
      } finally {
        await unsigned.close();
      }
      const automatic = await submitWebhook(await gitlabFixture.sameHeadReviewerAssignment());
      assert.equal(automatic.statusCode, 200);
      const autoResult = automatic.json() as { status?: string; reason?: string };
      assert.equal(autoResult.status, "ignored");
      assert.equal(autoResult.reason, "head_sha_already_reviewed");
      console.log(`Ordinary ${runtime.kind} automatic review stayed suppressed on the already reviewed head`);
    }
    await closeReview(reviewed);
    return reviewed;
  } finally {
    await worker.shutdown(5_000).catch(() => undefined);
    try { await queue.close(); }
    finally { await app.close(); }
  }
}
