import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { enforceGateDeps, ENFORCE_FIXTURE_OWNER, setupEnforce } from "./helpers/enforce-fixture.ts";
import { createAddonRunnerSupport } from "../apps/server/src/launch-runner-support.ts";
import { createTaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import { reviewBrowserOffAtClaim } from "../apps/server/src/review-visual-verification.ts";
import { pinVisualReview } from "../apps/server/src/runtime/substrate/visual-review.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { mergeRunnerContextReusePayload, runnerContextReuseEnabled } from "../apps/server/src/context-reuse.ts";
import { payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { rerunTask } from "../apps/server/src/http/task-rerun.ts";
import type { GitLabUserAuth } from "../apps/server/src/http/gitlab-user-auth.ts";
import { DOCKER_LIVE_QUESTION_KEY } from "../apps/server/src/review-question/public-task.ts";
import { InMemoryStore, taskRequesterGitLabUserIds, type CreateTaskInput } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { MANUAL_REVIEW_RERUN_REASON } from "../packages/shared/src/index.ts";
import { formatGitLabTaskNote, taskConsoleUrl } from "../apps/server/src/reporter.ts";

it.each(["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"] as const)("confirms only the current bot receipt for %s", async trigger => {
  const store = new InMemoryStore(), config = createConfig(), queue = createQueue();
  const sha = "a".repeat(40), other = "b".repeat(40);
  const source = await store.createTask(createReviewInput({ trigger, headSha: sha }));
  const task = await store.updateTask(source.id, { status: "COMPLETED", reportStatus: "REPORTED", statusNoteId: "91",
    reportableGeneration: 1, reportableHeadSha: sha });
  const lifecycle = { projectId: 123, mergeRequestIid: 45, generation: 1, headSha: sha,
    containerId: "", workspacePath: "", status: "OPEN" as const };
  await store.upsertMergeRequestLifecycle(lifecycle);
  const body = formatGitLabTaskNote({ task, title: "CI Agent 任务已完成", status: "COMPLETED",
    taskUrl: taskConsoleUrl(config.publicBaseUrl, task.id), lines: ["private-digest"], zeroFindings: true });
  const note = { id: 91, author: { id: 7 }, project_id: 123, noteable_type: "MergeRequest", noteable_iid: 45, body };
  const live = { project_id: 123, iid: 45, state: "opened", sha, diff_refs: { head_sha: sha } };
  const getMergeRequestNote = vi.fn(async () => note);
  const getMergeRequest = vi.fn(async () => live);
  const app = await createEnforceServerApp({ store, config, queue, runner: createRunner() as unknown as DockerAgentRunner,
    gitlabClient: { getMergeRequest, getMergeRequestNote, getCurrentUser: async () => ({ id: 7 }) } });
  const read = () => app.inject({ method: "GET", url: "/api/tasks/" + task.id + "/review-receipt" });
  try {
    const verified = await read();
    expect(verified.json()).toEqual({ taskId: task.id, projectId: 123, mergeRequestIid: 45, headSha: sha,
      generation: 1, noteId: "91" });
    expect(getMergeRequestNote).toHaveBeenCalledWith(123, 45, "91", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    for (const change of [{ author: { id: 8 } }, { id: 92 }, { project_id: 456 }, { noteable_iid: 46 },
      { body: body.replaceAll(task.id, "other") }, { body: body.replaceAll(sha, other) + "\n\n" + body }]) {
      getMergeRequestNote.mockResolvedValueOnce({ ...note, ...change });
      expect((await read()).statusCode).toBe(409);
    }
    getMergeRequest.mockResolvedValueOnce({ ...live, sha: other });
    expect((await read()).statusCode).toBe(409);
    getMergeRequestNote.mockRejectedValueOnce(new Error("private-gitlab-error"));
    expect((await read()).json()).toEqual({ error: "review_receipt_unconfirmed" });
    await store.upsertMergeRequestLifecycle({ ...lifecycle, generation: 2 });
    expect((await read()).statusCode).toBe(409);
    expect(queue.enqueue).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

describe("operator review rerun API", () => {
  it.each(["docker", "substrate"])("attributes accepted %s reruns to the destination before dispatch", async backend => {
    const store = new InMemoryStore(), config = createConfig(), queue = createQueue();
    const sha = "a".repeat(40);
    const source = await store.createTask(createReviewInput({ headSha: sha,
      triggerActor: { gitlabUserId: 5, username: "original" }, approvalActor: { gitlabUserId: 6, username: "approver" } }));
    await store.updateTask(source.id, { status: "FAILED" });
    let id = 7;
    const userAuth = { enabled: true, hasProjectAccess: async () => true,
      authenticate: async () => ({ id, username: "operator-" + id, scopes: ["api", "write_repository"] }) } as unknown as GitLabUserAuth;
    const app = await createEnforceServerApp({ config, store, queue, runner: createRunner() as unknown as DockerAgentRunner,
      userAuth, nativeReviewScope: () => backend === "substrate",
      gitlabClient: { getMergeRequest: async () => ({ state: "opened", iid: 45, project_id: 123, source_project_id: 123,
        source_branch: "feature", target_branch: "main", sha, diff_refs: { head_sha: sha } }) } });
    const actors = async (taskId: string) => (await store.listAuditEvents({ taskId, actions: ["rerun"] })).map(e => e.actor?.gitlabUserId).sort();
    const atDispatch: (number | undefined)[][] = [];
    vi.mocked(queue.enqueue).mockImplementation(async taskId => { atDispatch.push(await actors(taskId)); });
    const post = (action: string, payload = {}) => app.inject({ method: "POST", url: `/api/tasks/${source.id}/${action}`,
      headers: { origin: config.publicBaseUrl }, payload });
    const detail = async (taskId: string) =>
      (await app.inject({ method: "GET", url: `/api/tasks/${taskId}` })).json();
    try {
      const first = await post("review");
      expect(first.statusCode, first.body).toBe(200);
      const { taskId } = first.json<{ taskId: string }>();
      const created = (await store.getTask(taskId))!;
      expect(taskRequesterGitLabUserIds(created, [])).toEqual([7]);
      id = 8;
      expect((await post("rerun")).json()).toMatchObject({ taskId, deduped: true });
      expect(await actors(taskId)).toEqual([7, 8]);
      expect(await actors(source.id)).toEqual([]);
      expect(atDispatch).toEqual([[7]]);
      expect((await detail(taskId)).personalStatus).toMatchObject({ phase: "queued", taskId });
      const actionSince = new Date().toISOString();
      await store.updateTask(taskId, { awaitingActorOauthSince: actionSince, awaitingActorOauthUserId: 7 });
      expect((await detail(taskId)).personalStatus.phase).toBe("queued");
      id = 7;
      expect((await detail(taskId)).personalStatus).toMatchObject({ phase: "action_required", actionSince });
      id = 8;
      await store.updateTask(taskId, { status: "RUNNING" });
      expect((await detail(taskId)).personalStatus.phase).toBe("running");
      expect((await post("review")).json()).toMatchObject({ taskId, status: "running", deduped: true });
      id = 12;
      expect((await post("rerun")).json()).toMatchObject({ taskId, status: "running", deduped: true });
      id = 9;
      const rejected = await post("review", { scope: "full" });
      expect(rejected.statusCode).toBe(409);
      expect(rejected.json().taskId).toBe(taskId);
      await store.createAuditEvent({ projectId: 123, taskId: source.id, action: "rerun", source: "console",
        result: "200", actor: { gitlabUserId: 10, username: "legacy" } });
      expect((await detail(source.id)).requesterGitLabUserIds).toEqual([]);
      expect((await detail(taskId)).requesterGitLabUserIds).toEqual([7, 8, 12]);
      expect(await detail(taskId)).not.toHaveProperty("personalStatus");
      id = 6;
      expect(await detail(taskId)).not.toHaveProperty("personalStatus");
      id = 12;
      await store.updateTask(taskId, { status: "CANCELLED" });
      expect((await detail(taskId)).personalStatus.phase).toBe("cancelled");
      expect(created).toMatchObject({ triggerActor: { gitlabUserId: 7 }, approvalActor: { gitlabUserId: 6 } });
      expect(queue.enqueue).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });

  it.each([
    ["docker", "SLASH_REVIEW", "addon-agy"], ["substrate", "SLASH_REVIEW", "addon-agy"],
    ["docker", "MR_ASSIGNED_REVIEW", "addon-ink"], ["substrate", "MR_ASSIGNED_REVIEW", "addon-ink"],
  ] as const)("rechecks the original addon on a %s %s rerun (%s)", async (backend, trigger, agent) => {
    const store = new InMemoryStore(), config = createConfig(), queue = createQueue();
    const headSha = "a".repeat(40);
    const image = "example.test/review@sha256:" + "b".repeat(64);
    config.codingAgentAddons = [{ id: agent, displayName: "Synthetic review", login: ["apikey"], operations: ["review"],
      image: "example.test/cli@sha256:" + "a".repeat(64),
      ...(agent === "addon-agy" ? { substrateGeminiImage: image } : { substrateAnthropicImage: image }) }];
    const owner = ENFORCE_FIXTURE_OWNER;
    const credential = await store.createCredential({ id: "fixture-review", agent, method: "apikey", label: "Review",
      ownerGitlabUserId: owner.id, ownerUsername: owner.username, storageDir: "fixture-review" });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent, targetKind: "system", boundByUserId: owner.id });
    const source = await store.createTask(createReviewInput({ agent, trigger, headSha,
      ...(trigger === "SLASH_REVIEW" && { command: { kind: "review", scope: "diff", agent } }) }));
    await store.updateTask(source.id, { status: "FAILED" });
    const { gitlab, cache } = enforceGateDeps(store, config);
    const dispatcher = backend === "substrate" ? new SubstrateReviewDispatcher({
      project: source.project, modelProvider: "codex-native-oauth", codingAgentAddons: config.codingAgentAddons,
      gitlab: {}, receipts: {},
    } as unknown as ConstructorParameters<typeof SubstrateReviewDispatcher>[0]) : undefined;
    const app = await createEnforceServerApp({ config, store, queue, runner: createRunner() as unknown as DockerAgentRunner,
      nativeReviewScope: task => dispatcher?.supportsScope(task) ?? false,
      gitlabClient: { getMergeRequest: async () => ({ state: "opened", iid: 45, project_id: 123, source_project_id: 123,
        source_branch: "feature", target_branch: "main", sha: headSha, diff_refs: { head_sha: headSha } }) },
      launchGate: createTaskLaunchGate({ gitlab, cache, store, config, memoTtlMs: 0,
        runnerSupport: createAddonRunnerSupport(config, dispatcher) }),
    });
    try {
      const retry = () => app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun`, payload: {} });
      const response = await retry();
      expect(response.statusCode, response.body).toBe(200);
      const { taskId } = response.json<{ taskId: string }>();
      expect(await store.getTask(taskId)).toMatchObject({ trigger: "SLASH_REVIEW", agent,
        ...(dispatcher && { headSha }), payload: { providerRequest: { agent }, providerPreResolved: { agent, credentialId: credential.id } } });
      await store.updateTask(taskId, { status: "FAILED" });
      config.codingAgentAddons = [];
      expect((await retry()).statusCode).toBe(409);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it.each(["off", "unmatched"])("keeps an older direct Issue browser decision (%s) through retry", async status => {
    const store = new InMemoryStore();
    const { config, launchGate } = await setupEnforce(store, createConfig());
    const actor = { gitlabUserId: 77, username: "driver" };
    const issueAutomation = { intent: "implementation", labels: ["copilot/planned"] };
    const source = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLANNED_IMPLEMENTATION", triggerActor: actor, payload: { issueAutomation },
    }));
    // A new claim can pin the disabled setting even before a runner decision exists.
    expect(await reviewBrowserOffAtClaim(store, source)).toBe(true);
    const sourceTask = await store.updateTask(source.id, {
      status: "FAILED", startedAt: source.createdAt, headSha: "a".repeat(40),
      payload: payloadWithSubstrateReview({ issueAutomation, substrateVisualVerification: status }),
    });
    await store.updateProjectSettings(source.project.id, { reviewVisualVerification: true,
      reviewVisualRules: { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: ["ui"] } });
    const retry = await rerunTask({ sourceTask, moduleRerunnable: () => undefined, actor, options: { agent: "codex" },
      config, launchGate, store, queue: createQueue() });
    expect(retry).toMatchObject({ statusCode: 200, body: { status: "queued", deduped: false } });
    const taskId = retry.body["taskId"] as string;
    const task = (await store.claimProcessTask({ taskId, runOwner: "retry", workerPhase: "PREPARING", substrateReview: true,
      now: new Date().toISOString(), claimUntil: new Date(Date.now() + 120000).toISOString() }))!;
    const getIssue = vi.fn(async () => ({ iid: 7, project_id: 123, state: "opened", confidential: false, labels: ["ui"] }));
    const pinned = await pinVisualReview(task, "retry", store, { getIssue }, () => true, new AbortController().signal);
    expect(pinned.task.payload).toMatchObject({ reviewBrowserOffTaskId: taskId, substrateVisualVerification: "off" });
    expect(getIssue).not.toHaveBeenCalled();
  });

  it.each(["docker", "substrate"] as const)("retains the started language and no-integration on a %s review retry", async backend => {
    const store = new InMemoryStore();
    const head = "a".repeat(40);
    const native = backend === "substrate";
    const app = await createEnforceServerApp({
      config: createConfig(), store, queue: createQueue(), runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient: { getMergeRequest: async () => ({ state: "opened", iid: 45, project_id: 123, source_project_id: 123,
        source_branch: "feature", target_branch: "main", sha: head, diff_refs: { head_sha: head, base_sha: "b".repeat(40) } }) },
      nativeReviewScope: () => native,
    });
    try {
      const source = await store.createTask(createReviewInput({
        trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff", integration: false }, headSha: head,
      }));
      const claim = { workerPhase: "PREPARING", substrateReview: native, now: new Date().toISOString(),
        claimUntil: new Date(Date.now() + 120000).toISOString() } as const;
      await store.claimProcessTask({ ...claim, taskId: source.id, runOwner: "first", promptLanguage: "none" });
      await store.updateTask(source.id, { status: "FAILED" });
      await store.updateProjectSettings(123, { promptLanguage: "en" });
      const url = `/api/tasks/${source.id}/review`;
      const result = await app.inject({ method: "POST", url });
      expect(result.statusCode, result.body).toBe(200);
      const { taskId } = result.json<{ taskId: string }>();
      expect(taskId).not.toBe(source.id);
      const retry = await store.claimProcessTask({ ...claim, taskId, runOwner: "second", promptLanguage: "en" });
      expect(retry).toMatchObject({
        command: { integration: false }, payload: { taskPromptLanguage: { taskId, value: "none" } },
      });
      expect((await app.inject({ method: "POST", url, payload: { integration: true } })).statusCode).toBe(409);
    } finally { await app.close(); }
  });

  it.each([
    ["MR_FIX_PLAN_REVISED", "substrate"],
    ["MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "substrate"],
    ["MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "docker"],
  ] as const)("passes admission after console POST for %s on %s without changing the approved source", async (trigger, backend) => {
      const native = backend === "substrate";
      const route = (payload: object) => native ? payloadWithSubstrateReview(payload) : { ...payload, runnerRoute: "docker" };
      const store = new InMemoryStore();
      const queue = createQueue();
      const headSha = "a".repeat(40);
      const details = { state: "opened", iid: 45, project_id: 123, source_project_id: 123, source_branch: "feature",
        target_branch: "main", sha: headSha, diff_refs: { head_sha: headSha, base_sha: "b".repeat(40) } };
      const getMergeRequest = vi.fn(async () => details);
      let nativeAvailable = native;
      const app = await createEnforceServerApp({ config: createConfig(), store, queue, nativeReviewScope: () => nativeAvailable,
        runner: createRunner() as unknown as DockerAgentRunner, gitlabClient: { getMergeRequest } });
      try {
        const projectId = 123, mergeRequestIid = 45, generation = 1;
        const scope = { projectId, mergeRequestIid, headSha, generation };
        await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", generationStartedAt: new Date().toISOString(),
          containerId: "", workspacePath: "" });
        const plan = await store.createTask(createReviewInput({ trigger: "MR_FIX_PLAN", headSha }));
        await store.updateTask(plan.id, { status: "COMPLETED" });
        const planHash = "b".repeat(64);
        const artifact = await store.createMergeRequestPlanArtifact({ ...scope, taskId: plan.id, planHash,
          sourceBranch: "feature", targetBranch: "main", sourcePath: "/tmp/fake", sourceTokenHash: "token",
          publicSourceUrl: "https://example.org/source", plannotatorUrl: "https://example.org/plan" });
        const approvalActor = { gitlabUserId: 42, username: "approver" };
        const artifactId = artifact.id, approvalNoteId = "445";
        const approved = trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
        const base = { providerPreResolved: { agent: "codex", method: "oauth", resolvedAt: "old" } };
        const pinned = approved ? { ...base, approvedPlan: { artifactId, planHash, approvalNoteId } }
          : mergeRunnerContextReusePayload({ ...base, mrFixPlan: { previousArtifactId: artifactId, previousPlanHash: planHash } },
            runnerContextReuseEnabled("mr_fix_plan", { ...scope, source: "plan_artifact", taskId: plan.id, artifactId, planHash }));
        const source = await store.createTask(createReviewInput({ trigger, headSha, payload: route(pinned),
          ...(approved ? { approvalActor } : { command: { kind: "plan" as const, action: "revise" as const, feedback: "adjust" } }) }));
        await store.updateTask(source.id, { status: "FAILED" });
        if (approved) await store.approveMergeRequestPlanArtifact({ artifactId, approvalActor, approvalNoteId, implementationTaskId: source.id });
        const submit = () => app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun`, payload: { agent: "codex" } });
        getMergeRequest.mockResolvedValueOnce({ ...details, source_branch: "changed" });
        expect((await submit()).statusCode).toBe(409);
        if (native) {
          await store.updateTask(source.id, { payload: route({ ...pinned, providerRequest: { provider: "copilot" } }) });
          expect((await submit()).statusCode).toBe(409);
          await store.updateTask(source.id, { payload: route(pinned) });
          if (approved) {
            nativeAvailable = false;
            expect((await submit()).statusCode).toBe(409);
            expect((await store.getMergeRequestPlanArtifact(artifactId))?.implementationTaskId).toBe(source.id);
            nativeAvailable = true;
          }
        } else {
          await store.updateTask(source.id, { status: "CANCELLED" });
          const invalid = await app.inject({ method: "POST", url: '/api/tasks/' + source.id + '/rerun', payload: { workspaceMode: "drop" } });
          expect(invalid.statusCode).toBe(400);
        }
        expect(queue.enqueue).not.toHaveBeenCalled();
        const clicks = await Promise.all([submit(), submit()]);
        const response = clicks.find(reply => reply.statusCode === 200 && !reply.json().deduped)!;
        expect(response, clicks.map(reply => reply.body).join(",")).toBeDefined();
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
        const { taskId } = response.json<{ taskId: string }>();
        const task = (await store.getTask(taskId))!;
        if (!native) {
          expect(task).toMatchObject({ headSha, generation, approvalActor, payload: {
            runnerRoute: "docker", mrWorkspaceMode: "inherit", approvedPlan: { artifactId, planHash, approvalNoteId, retryOfTaskId: source.id },
          } });
          expect(await store.getMergeRequestPlanArtifact(artifactId)).toMatchObject({ implementationTaskId: taskId, approvalActor, approvalNoteId });
          expect((await submit()).statusCode).toBe(409);
          return;
        }
        expect(task.payload).toMatchObject({ providerPreResolved: { agent: "codex", method: "oauth", resolvedAt: expect.not.stringMatching(/^old$/) } });
        expect(task.payload).not.toHaveProperty("providerRequest");
        const dispatcher = new SubstrateReviewDispatcher({ project: source.project, modelProvider: "codex-native-oauth",
          allowMrFixPlan: true, allowApprovedMrImplementation: true, receipts: { gitCandidate: vi.fn() }, gitlab: {},
        } as unknown as ConstructorParameters<typeof SubstrateReviewDispatcher>[0]);
        dispatcher.assertPlanPrerequisites(task, false);
        expect(dispatcher.supports(task)).toBe(true);
        if (approved) {
          expect(task.payload).toMatchObject({ runnerSubstrateReview: true });
          expect(task.approvalActor).toMatchObject(approvalActor);
          expect(await store.getMergeRequestPlanArtifact(artifactId)).toMatchObject({ implementationTaskId: taskId, approvalActor, approvalNoteId });
          const stale = await submit();
          expect(stale.statusCode).toBe(409);
          expect(stale.json()).toMatchObject({ taskId });
          await store.updateTask(task.id, { status: "FAILED",
            payload: payloadWithSubstrateReview({ ...pinned, providerRequest: { agent: "codex" } }) });
          const retry = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/rerun`, payload: { agent: "codex" } });
          expect(retry.statusCode, retry.body).toBe(200);
          const nextId = retry.json<{ taskId: string }>().taskId;
          expect(nextId).not.toBe(taskId);
          expect(await store.getMergeRequestPlanArtifact(artifactId)).toMatchObject({ implementationTaskId: nextId, approvalActor, approvalNoteId });
          expect((await store.getTask(nextId))?.payload).not.toHaveProperty("providerRequest");
        } else {
          await store.updateTask(taskId, { status: "COMPLETED" });
          await store.createMergeRequestPlanArtifact({ ...artifact, id: "replacement", taskId, planHash: "c".repeat(64) });
          expect((await submit()).statusCode).toBe(409);
        }
        expect(queue.enqueue).toHaveBeenCalledTimes(approved ? 2 : 1);
      } finally { await app.close(); }
    },
  );

  it.each([
    ["review", "MR_ASSIGNED_REVIEW", false], ["rerun", "MR_ASSIGNED_REVIEW", false],
    ["rerun", "SLASH_REVIEW", false], ["rerun", "SLASH_REVIEW", true],
  ] as const)("pins live GitLab HEAD for %s of %s (previous language %s) and refuses stale or unverified metadata", async (action, trigger, pinned) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const head = "a".repeat(40);
    const details = { state: "opened", iid: 45, project_id: 123, source_project_id: 123, source_branch: "feature",
      target_branch: "main", sha: head, diff_refs: { head_sha: head, base_sha: "b".repeat(40) } };
    const getMergeRequest = vi.fn(async () => details);
    const app = await createEnforceServerApp({
      config: createConfig(), store, queue, runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient: { getMergeRequest }, nativeReviewScope: task => task.trigger === "SLASH_REVIEW" && task.agent === "codex",
    });
    try {
      const source = await store.createTask(createReviewInput({
        trigger, headSha: trigger === "SLASH_REVIEW" && !pinned ? undefined : "f".repeat(40),
        retryPromptLanguage: pinned ? "none" : undefined, retryReviewBrowserOff: pinned,
        ...(trigger === "SLASH_REVIEW" ? { command: { kind: "review" as const, scope: "diff" as const } } : {}),
      }));
      await store.updateTask(source.id, { status: "FAILED" });
      const submit = () => app.inject({ method: "POST", url: `/api/tasks/${source.id}/${action}` });
      getMergeRequest.mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ ...details, sha: "c".repeat(40) })
        .mockResolvedValueOnce({ ...details, source_project_id: 456 })
        .mockResolvedValueOnce({ ...details, state: "closed" });
      for (let i = 0; i < 4; ++i) expect((await submit()).statusCode).toBe(409);
      expect(queue.enqueue).not.toHaveBeenCalled();
      const response = await submit();
      expect(response.statusCode).toBe(200);
      const { taskId } = response.json<{ taskId: string }>();
      expect(await store.getTask(taskId)).toMatchObject({ trigger: "SLASH_REVIEW", generation: 1, headSha: head });
      if (pinned) {
        const claimed = await store.claimProcessTask({
          taskId, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 120000).toISOString(),
          runOwner: "new-head", workerPhase: "PREPARING", substrateReview: true, promptLanguage: "en",
        });
        expect(claimed?.payload).toMatchObject({ taskPromptLanguage: { taskId, value: "en" } });
        expect(claimed?.payload).not.toHaveProperty("reviewBrowserOffTaskId");
      }
      expect((await submit()).json()).toMatchObject({ taskId, deduped: true });
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it("refuses to rerun the review view's and the profile's scan / notice tasks through the real route wiring (module console hooks, 1.3 H6b-2, P2-6)", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    for (const trigger of ["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE", "MR_REVIEW_VIEW_HOVER", "PROFILE_DEPENDENCY_SCAN", "PROFILE_CHANGE_NOTICE"] as const) {
      const sourceTask = await store.createTask(createReviewInput({ trigger, payload: {}, dedupeSuffix: trigger }));
      await store.updateTask(sourceTask.id, { status: "COMPLETED", completedAt: new Date(20_000).toISOString() });
      const response = await app.inject({ method: "POST", url: `/api/tasks/${sourceTask.id}/rerun` });
      expect(response.statusCode, trigger).toBe(400);
      expect(response.json(), trigger).toEqual({ error: "Task trigger cannot be rerun" });
    }
    expect(queue.enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not let a rerun inherit the source task's provider launch record", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Implement the requested fix." },
      payload: {
        webhook: 1,
        providerResolved: { actual: "copilot", requested: "copilot" },
        providerRequest: { provider: "copilot" },
      },
    }));
    await store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date(20_000).toISOString(),
    });

    const response = await app.inject({ method: "POST", url: `/api/tasks/${sourceTask.id}/rerun` });
    expect(response.statusCode).toBe(200);
    const task = await store.getTask(response.json<{ taskId: string }>().taskId);
    const payload = task?.payload as Record<string, unknown>;
    // The rerun is PENDING and has contacted no upstream. Inheriting the
    // record made it claim it had already run on copilot — and it may not even
    // resolve to copilot when it launches.
    expect(payload.providerResolved).toBeUndefined();
    // Everything else about the payload rides along, including the reserved
    // per-task request channel, which is intent rather than outcome. The rerun
    // also records the source task's agent as its own explicit choice (#82
    // P2-2), while the legacy `provider` channel survives untouched.
    expect(payload.webhook).toBe(1);
    expect(payload.providerRequest).toEqual({ agent: "codex", provider: "copilot" });

    await app.close();
  });

  it("keeps a slash fix task as fix work when run again is clicked", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Implement the requested fix." },
      generation: 2,
    }));
    await store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date(20_000).toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(10_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      status: "OPEN",
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; deduped: boolean }>();
    expect(body).toMatchObject({ status: "queued", deduped: false });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "SLASH_FIX",
      agent: "codex",
      command: { kind: "fix", instruction: "Implement the requested fix." },
      generation: 2,
      rerunReason: "manual_task_rerun",
      payload: sourceTask.payload,
    });
    expect(task?.headSha).toBeUndefined();
    await expect(store.getLogs(body.taskId)).resolves.toEqual([
      expect.objectContaining({
        stream: "system",
        message: `Task re-triggered from task ${sourceTask.id}`,
      }),
    ]);

    await app.close();
  });

  it("audits no-plan reruns before enqueueing with the current operator", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const order: string[] = [];
    const createAuditEvent = store.createAuditEvent.bind(store);
    vi.spyOn(store, "createAuditEvent").mockImplementation(async (input) => {
      order.push("audit");
      return createAuditEvent(input);
    });
    vi.mocked(queue.enqueue).mockImplementation(async () => {
      order.push("enqueue");
    });
    const approvalActor = {
      gitlabUserId: 7,
      username: "alice",
      email: "alice@example.test",
    };
    const currentActor = {
      gitlabUserId: 8,
      username: "bob",
      email: "bob@example.test",
    };
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Implement now.", noPlan: true },
      headSha: "sha-no-plan",
      lastReviewedSha: "sha-reviewed",
      generation: 2,
      approvalActor,
    }));
    const completedSourceTask = await store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date(20_000).toISOString(),
    });

    const response = await rerunTask({
      moduleRerunnable: () => undefined,
      sourceTask: completedSourceTask,
      config: createConfig(),
      store,
      queue,
      actor: currentActor,
    });

    expect(response).toMatchObject({ statusCode: 200, body: { status: "queued", deduped: false } });
    const task = await store.getTask(response.body["taskId"] as string);
    expect(task).toMatchObject({
      trigger: "SLASH_FIX",
      command: { kind: "fix", noPlan: true },
      headSha: "sha-no-plan",
      lastReviewedSha: "sha-reviewed",
      generation: 2,
      triggerActor: currentActor,
      approvalActor: currentActor,
    });
    expect(order).toEqual(["audit", "enqueue"]);
    const events = await store.listAuditEvents({ taskId: task!.id });
    expect(taskRequesterGitLabUserIds(task!, events)).toEqual([8]);
    expect(events).toEqual([
      expect.objectContaining({
        actor: currentActor,
        action: "fix_approve",
        source: "console",
        result: "skipped_plan",
      }),
    ]);
  });

  it("dedupes an active no-plan rerun but creates another round after it finishes", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Implement now.", noPlan: true },
      headSha: "sha-no-plan",
      generation: 2,
    }));
    await store.updateTask(sourceTask.id, { status: "COMPLETED", completedAt: new Date(20_000).toISOString() });

    const [first, duplicate] = await Promise.all([
      app.inject({ method: "POST", url: `/api/tasks/${sourceTask.id}/rerun` }),
      app.inject({ method: "POST", url: `/api/tasks/${sourceTask.id}/rerun` }),
    ]);
    const firstBody = first.json<{ taskId: string; deduped: boolean }>();
    expect(duplicate.json()).toMatchObject({ taskId: firstBody.taskId, deduped: true });
    await store.updateTask(firstBody.taskId, {
      status: "COMPLETED",
      completedAt: new Date(30_000).toISOString(),
    });

    const second = await app.inject({ method: "POST", url: `/api/tasks/${sourceTask.id}/rerun` });
    const secondBody = second.json<{ taskId: string; deduped: boolean }>();
    expect(secondBody).toMatchObject({ deduped: false });
    expect(secondBody.taskId).not.toBe(firstBody.taskId);
    expect(queue.enqueue).toHaveBeenCalledTimes(2);

    await app.close();
  });

  it("reports a no-plan rerun conflict instead of claiming it was queued", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Implement now.", noPlan: true },
      headSha: "sha-no-plan",
      generation: 2,
    }));
    await store.updateTask(sourceTask.id, { status: "COMPLETED", completedAt: new Date(20_000).toISOString() });
    const activePlan = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      command: { kind: "fix", instruction: "Plan it." },
      headSha: "sha-no-plan",
      generation: 2,
      dedupeSuffix: "active-plan",
    }));

    const response = await app.inject({ method: "POST", url: `/api/tasks/${sourceTask.id}/rerun` });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Merge request plan or write task already active",
      taskId: activePlan.id,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(2);

    await app.close();
  });

  it("keeps reruns and retries idempotent when the requester audit fails", async () => {
    const store = new InMemoryStore(), queue = createQueue();
    const source = await store.createTask(createReviewInput());
    const sourceTask = await store.updateTask(source.id, { status: "FAILED" });
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const retry = (gitlabUserId: number) => rerunTask({ sourceTask, store, queue, config: createConfig(),
      moduleRerunnable: () => undefined, actor: { gitlabUserId, username: "requester-" + gitlabUserId } });
    const first = await retry(7);
    expect(first.statusCode).toBe(200);
    const joined = { statusCode: 200, body: { taskId: first.body.taskId, deduped: true } };
    expect(await retry(8)).toMatchObject(joined);
    expect(await retry(8)).toMatchObject(joined);
    const task = (await store.getTask(String(first.body.taskId)))!;
    expect(taskRequesterGitLabUserIds(task, await store.listAuditEvents({ taskId: task.id }))).toEqual([7]);
    expect(queue.enqueue).toHaveBeenCalledOnce();
  });

  it("fails a no-plan rerun without enqueueing when its mandatory audit fails", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const queue = createQueue();
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_BATCH",
      command: { kind: "batch", items: ["Implement now."], raw: "Implement now.", noPlan: true },
      headSha: "sha-no-plan",
      generation: 2,
    }));
    const failedSourceTask = await store.updateTask(sourceTask.id, {
      status: "FAILED",
      completedAt: new Date(20_000).toISOString(),
    });

    const response = await rerunTask({ sourceTask: failedSourceTask, moduleRerunnable: () => undefined, config: createConfig(), store, queue });
    const taskId = response.body["taskId"] as string;

    expect(response).toMatchObject({ statusCode: 500, body: { error: "No-plan rerun audit failed" } });
    expect(queue.enqueue).not.toHaveBeenCalled();
    await expect(store.getTask(taskId)).resolves.toMatchObject({
      status: "FAILED",
      errorMessage: expect.stringContaining("audit unavailable"),
    });
  });

  it.each(["IGNORED", "CANCELLED"] as const)("never turns an ignored auto-fix decision (%s) into a write", async status => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({ config: createConfig(), store, queue,
      runner: createRunner() as unknown as DockerAgentRunner });
    try {
      const source = await store.createTask(createReviewInput({ trigger: "MR_AUTO_FIX", payload: {
        autoFix: { source: { kind: "discussion" }, ...(status === "IGNORED" ? {} : { ignoredReason: "auto_fix_decision_no_fix" }) },
      } }));
      await store.updateTask(source.id, { status });
      const response = await app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun`, payload: { agent: "codex" } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain("/fix");
      expect(queue.enqueue).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["OPEN", "CLOSED", "concurrent reopen", "review follow-up"] as const)("retries a cancelled automatic repair only as a native approval plan (%s)", async mode => {
    const followup = mode === "review follow-up";
    const status = mode === "OPEN" || followup ? "OPEN" : "CLOSED";
    const store = new InMemoryStore();
    const queue = createQueue();
    const headSha = "a".repeat(40);
    const details = { state: "opened", iid: 45, project_id: 123, source_project_id: 123, source_branch: "feature",
      target_branch: "main", sha: headSha, diff_refs: { head_sha: headSha, base_sha: "b".repeat(40) } };
    const getMergeRequest = vi.fn(async () => details);
    const reviewFollowup = { discussionId: "d1", noteId: "41", noteBody: "Handle empty lists", authorUsername: "alice" };
    const source = await store.createTask(createReviewInput({ trigger: followup ? "MR_REVIEW_FOLLOWUP" : "MR_AUTO_FIX", headSha, payload: {
      runnerRoute: "docker", ...(followup ? { reviewFollowup } : { autoFix: { source: { kind: "discussion", discussionId: "d1" } } }),
      runnerContextReuse: { previous: { sessionId: "old" } },
    } }));
    await store.updateTask(source.id, { status: "CANCELLED" });
    await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, generation: 1, headSha, status,
      generationStartedAt: new Date().toISOString(), containerId: "", workspacePath: "" });
    const dispatcher = new SubstrateReviewDispatcher({ project: source.project, modelProvider: "codex-native-oauth",
      allowMrFixPlan: true, gitlab: {}, receipts: {},
    } as unknown as ConstructorParameters<typeof SubstrateReviewDispatcher>[0]);
    const app = await createEnforceServerApp({ config: createConfig(), store, queue,
      runner: createRunner() as unknown as DockerAgentRunner, gitlabClient: { getMergeRequest },
      nativeReviewScope: task => dispatcher.supportsScope(task) });
    try {
      const submit = (agent = "codex") => app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun`, payload: { agent } });
      getMergeRequest.mockResolvedValueOnce({ ...details, source_branch: "changed" });
      expect((await submit()).statusCode).toBe(409);
      expect((await submit("claude")).statusCode).toBe(409);
      expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe(status);
      expect(queue.enqueue).not.toHaveBeenCalled();
      if (mode === "concurrent reopen") {
        getMergeRequest.mockResolvedValueOnce(details).mockImplementationOnce(async () => {
          await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, generation: 2, headSha,
            status: "OPEN", containerId: "", workspacePath: "", activeTaskId: "webhook-task" });
          return details;
        });
        expect((await submit()).statusCode).toBe(409);
        expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject({ generation: 2, activeTaskId: "webhook-task" });
        expect(queue.enqueue).not.toHaveBeenCalled();
        return;
      }
      const response = await submit();
      expect(response.statusCode, response.body).toBe(200);
      const task = (await store.getTask(response.json().taskId))!;
      expect(task).toMatchObject({ trigger: "MR_FIX_PLAN", headSha, generation: status === "OPEN" ? 1 : 2,
        payload: { providerPreResolved: { method: "oauth" }, runnerContextReuse: { inheritContext: false } } });
      expect(task.payload).toMatchObject(followup
        ? { mrFixPlan: { source: { kind: "review_followup", ...reviewFollowup } }, reviewFollowup }
        : { mrFixPlan: { source: { kind: "comment_auto_fix" } }, autoFix: { source: { discussionId: "d1" } } });
      expect(task.approvalActor).toBeUndefined();
      expect(task.payload).not.toHaveProperty("providerRequest");
      expect(task.payload).not.toHaveProperty("runnerRoute");
      dispatcher.assertPlanPrerequisites(task, false);
      expect(dispatcher.supports(task)).toBe(true);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it("reopens a closed MR lifecycle for an auto-fix rerun when the GitLab MR is still open", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ state: "opened", sha: "sha-1" })),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_AUTO_FIX",
      payload: {
        autoFix: {
          source: { kind: "discussion", discussionId: "discussion-1" },
        },
      },
      headSha: "sha-1",
      lastReviewedSha: "sha-reviewed",
      generation: 2,
    }));
    await store.updateTask(sourceTask.id, {
      status: "CANCELLED",
      completedAt: new Date(20_000).toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(10_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-1",
      lastReviewedSha: "sha-reviewed",
      status: "CLOSED",
      closedAt: new Date(30_000).toISOString(),
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; deduped: boolean }>();
    expect(body).toMatchObject({ status: "queued", deduped: false });
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "MR_AUTO_FIX",
      generation: 3,
      headSha: "sha-1",
      lastReviewedSha: "sha-reviewed",
      rerunReason: "manual_task_rerun",
      payload: sourceTask.payload,
    });
    await expect(store.getMergeRequestLifecycle(123, 45)).resolves.toMatchObject({
      status: "OPEN",
      generation: 3,
      containerId: "",
      workspacePath: "",
      headSha: "sha-1",
      lastReviewedSha: "sha-reviewed",
    });

    await app.close();
  });

  it("keeps rejecting auto-fix rerun when the GitLab MR is closed", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ state: "closed" })),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_AUTO_FIX",
      payload: { autoFix: { source: { kind: "discussion", discussionId: "discussion-1" } } },
      headSha: "sha-1",
      generation: 1,
    }));
    await store.updateTask(sourceTask.id, {
      status: "CANCELLED",
      completedAt: new Date(20_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45);

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: string }>()).toEqual({ error: "Merge request lifecycle is closed" });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("keeps rejecting auto-fix rerun when the GitLab MR lookup fails", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => {
        throw new Error("GitLab unavailable");
      }),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_AUTO_FIX",
      payload: { autoFix: { source: { kind: "discussion", discussionId: "discussion-1" } } },
      headSha: "sha-1",
      generation: 1,
    }));
    await store.updateTask(sourceTask.id, {
      status: "CANCELLED",
      completedAt: new Date(20_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45);

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: string }>()).toEqual({ error: "Merge request lifecycle is closed" });
    expect(queue.enqueue).not.toHaveBeenCalled();
    await expect(store.getMergeRequestLifecycle(123, 45)).resolves.toMatchObject({ status: "CLOSED" });

    await app.close();
  });

  it("queues a manual review rerun for the selected merge request task", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "full", instruction: "重点看权限校验" },
      generation: 2,
    }));
    await store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date(20_000).toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(10_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      status: "OPEN",
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/review`,
      payload: { agent: "claude", integration: false },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; deduped: boolean }>();
    expect(body).toMatchObject({ status: "queued", deduped: false });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "SLASH_REVIEW",
      agent: "claude",
      command: { kind: "review", agent: "claude", scope: "full", integration: false, instruction: "重点看权限校验" },
      generation: 2,
      rerunReason: MANUAL_REVIEW_RERUN_REASON,
      payload: sourceTask.payload,
    });
    expect(task?.headSha).toBeUndefined();
    await expect(store.getLogs(body.taskId)).resolves.toEqual([
      expect.objectContaining({
        stream: "system",
        message: `Review re-triggered from task ${sourceTask.id}`,
      }),
    ]);

    await app.close();
  });

  it("routes an automatic review rerun through manual review semantics with the selected agent", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput({
      agent: "opencode",
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "opencode", resolvedAt: new Date(10_000).toISOString() },
      },
    }));
    await store.updateTask(sourceTask.id, {
      status: "BLOCKED_CREDENTIAL_SCOPE",
      completedAt: new Date(20_000).toISOString(),
      errorMessage: "no_credential_bound",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      generationStartedAt: new Date(10_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g1",
      workspacePath: "/tmp/ci-agent/123-mr-45-g1",
      headSha: "sha-1",
      activeTaskId: sourceTask.id,
      activeHeadSha: "sha-1",
      status: "OPEN",
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
      payload: { agent: "codex" },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; deduped: boolean }>();
    expect(body).toMatchObject({ status: "queued", deduped: false });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "SLASH_REVIEW",
      agent: "codex",
      command: { kind: "review", agent: "codex", scope: "diff" },
      generation: 1,
      rerunReason: MANUAL_REVIEW_RERUN_REASON,
      payload: {
        object_kind: "merge_request",
        providerRequest: { agent: "codex" },
      },
    });
    expect(task?.headSha).toBeUndefined();
    // The source task's stale opencode snapshot is not carried over. Under enforce
    // the rerun's own preflight resolves the selected agent afresh instead.
    const preResolved = (task?.payload as Record<string, unknown>).providerPreResolved as Record<string, unknown> | undefined;
    expect(preResolved).toMatchObject({ agent: "codex", source: "system" });
    expect(preResolved?.resolvedAt).not.toBe(new Date(10_000).toISOString());

    await app.close();
  });

  it("queues a generic rerun for a selected issue task", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      payload: { object_kind: "issue", action: "update" },
    }));
    await store.updateTask(sourceTask.id, {
      status: "FAILED",
      completedAt: new Date(20_000).toISOString(),
      errorMessage: "plan generation failed",
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; deduped: boolean }>();
    expect(body).toMatchObject({ status: "queued", deduped: false });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "ISSUE_ASSIGNED_PLAN",
      issue: sourceTask.issue,
      agent: "codex",
      payload: sourceTask.payload,
      rerunReason: "manual_task_rerun",
    });
    expect(task?.headSha).toBeUndefined();
    expect(task?.workspacePath).toBeUndefined();
    await expect(store.getLogs(body.taskId)).resolves.toEqual([
      expect.objectContaining({
        stream: "system",
        message: `Task re-triggered from task ${sourceTask.id}`,
      }),
    ]);

    await app.close();
  });

  it("rebinds an approved issue plan implementation when rerun from the task detail", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const planTask = await store.createTask(createIssueInput());
    const artifact = await store.createIssuePlanArtifact({
      taskId: planTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const sourceTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      payload: {
        runnerSubstrateReview: true,
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
    }));
    await store.updateTask(sourceTask.id, {
      status: "FAILED_POLICY",
      completedAt: new Date(20_000).toISOString(),
      errorMessage: "workspace contains credential token material",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "alice",
      implementationTaskId: sourceTask.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; deduped: boolean }>();
    expect(body).toMatchObject({ status: "queued", deduped: false });
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      issue: sourceTask.issue,
      payload: {
        approvedPlan: { artifactId: artifact.id, planHash: artifact.planHash, previousTaskId: sourceTask.id },
        runnerContextReuse: { target: "issue_plan", previous: { taskId: sourceTask.id } },
      },
      rerunReason: "manual_task_rerun",
    });
    await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
      implementationTaskId: body.taskId,
      approvalNoteId: "455",
      approvedByUsername: "alice",
    });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(task?.payload).not.toHaveProperty("runnerRoute");

    expect(task?.payload).not.toHaveProperty("runnerSubstrateReview");
    // The Worker pins the new route at claim time.
    await store.updateTask(body.taskId, { status: "FAILED", completedAt: new Date(30_000).toISOString(),
      payload: payloadWithSubstrateReview(task?.payload) });
    const stale = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ taskId: body.taskId });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);

    const rerunLatest = await app.inject({
      method: "POST",
      url: `/api/tasks/${body.taskId}/rerun`,
    });
    expect(rerunLatest.statusCode).toBe(200);
    const latestTaskId = rerunLatest.json<{ taskId: string }>().taskId;
    expect(latestTaskId).not.toBe(body.taskId);
    await expect(store.getTask(latestTaskId)).resolves.toMatchObject({
      payload: {
        approvedPlan: { previousTaskId: body.taskId },
        runnerContextReuse: { previous: { taskId: body.taskId, taskStatus: "FAILED" } },
      },
    });
    await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({ implementationTaskId: latestTaskId });
    expect(queue.enqueue).toHaveBeenCalledWith(latestTaskId);

    await store.updateTask(latestTaskId, { status: "FAILED", completedAt: new Date(40_000).toISOString() });
    const winner = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      payload: sourceTask.payload,
    }));
    await store.updateTask(winner.id, { status: "FAILED", completedAt: new Date(50_000).toISOString() });
    const compareAndSwap = store.retryIssuePlanArtifactImplementation.bind(store);
    const retryBinding = vi.spyOn(store, "retryIssuePlanArtifactImplementation").mockImplementationOnce(async (input) => {
      await compareAndSwap({ ...input, implementationTaskId: winner.id });
      const retryWinner = await app.inject({ method: "POST", url: `/api/tasks/${winner.id}/rerun` });
      expect(retryWinner.statusCode).toBe(200);
      expect(retryWinner.json()).toMatchObject({ deduped: false });
      return compareAndSwap(input);
    });
    const lost = await app.inject({ method: "POST", url: `/api/tasks/${latestTaskId}/rerun` });
    expect(lost.statusCode).toBe(409);
    const orphanId = retryBinding.mock.calls[0]![0].implementationTaskId;
    await expect(store.getTask(orphanId)).resolves.toMatchObject({ status: "SUPERSEDED" });
    await expect(store.getTask(winner.id)).resolves.toMatchObject({ status: "FAILED" });
    const successorId = retryBinding.mock.calls[1]![0].implementationTaskId;
    expect(successorId).not.toBe(orphanId);
    await expect(store.getTask(successorId)).resolves.toMatchObject({ status: "PENDING" });
    await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({ implementationTaskId: successorId });
    expect(queue.enqueue).toHaveBeenCalledTimes(3);
    expect(queue.enqueue).toHaveBeenLastCalledWith(successorId);

    await app.close();
  });

  it.each(["runnerContextReuse", "approvedPlan", "docker"] as const)(
    "preserves original console retry context semantics for %s",
    async legacyFlag => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const planTask = await store.createTask(createIssueInput());
      const artifact = await store.createIssuePlanArtifact({
        taskId: planTask.id, projectId: 123, issueIid: 7,
        planHash: "fixture-plan-hash", sourcePath: "/tmp/fixture-plan.md", sourceTokenHash: "fixture-token-hash",
        publicSourceUrl: "https://ci-agent.example/source.md", plannotatorUrl: "https://ci-agent.example/plan",
      });
      const source = await store.createTask(createIssueInput({
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        payload: {
          approvedPlan: {
            artifactId: artifact.id, planHash: artifact.planHash,
            ...(legacyFlag === "approvedPlan" ? { inheritContext: false } : {}),
          },
          ...(legacyFlag === "runnerContextReuse" ? { runnerContextReuse: { inheritContext: false } } : {}),
        },
      }));
      await store.updateTask(source.id, { status: "FAILED", completedAt: new Date(20_000).toISOString() });
      await store.approveIssuePlanArtifact({ artifactId: artifact.id, approvalNoteId: "455", implementationTaskId: source.id });
      const preflight = vi.fn(async (_intent: { payload?: unknown }) => ({ admit: true as const, payload: {} }));
      const app = await createEnforceServerApp({
        config: createConfig(), store, queue, runner: createRunner() as unknown as DockerAgentRunner, launchGate: { preflight, resolvePreferredAgent: async () => undefined },
      });
      try {
        const response = await app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun` });
        expect(response.statusCode).toBe(200);
        expect(preflight).toHaveBeenCalledOnce();
        const task = await store.getTask(response.json<{ taskId: string }>().taskId);
        const beforeLaunch = preflight.mock.calls[0]![0].payload as Record<string, unknown>;
        const persisted = task?.payload as Record<string, unknown>;
        expect(beforeLaunch.runnerContextReuse).toEqual(legacyFlag === "runnerContextReuse" ? { inheritContext: false } : undefined);
        expect(beforeLaunch.approvedPlan).toEqual({ artifactId: artifact.id, planHash: artifact.planHash,
          ...(legacyFlag === "approvedPlan" ? { inheritContext: false } : {}) });
        expect(persisted.runnerContextReuse).toEqual(beforeLaunch.runnerContextReuse);
        expect(persisted.approvedPlan).toEqual(beforeLaunch.approvedPlan);
      } finally {
        await app.close();
      }
    },
  );

  it("drops the historical route and resets the issue context after an explicit clear", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const ancestor = await store.createTask(createIssueInput({ payload: { runnerRoute: "ax" } }));
    const artifact = await store.createIssuePlanArtifact({
      taskId: ancestor.id, projectId: 123, issueIid: 7, planHash: "plan-hash", sourcePath: "/tmp/plan.md",
      sourceTokenHash: "source-hash", publicSourceUrl: "https://ci-agent.example/source.md", plannotatorUrl: "https://ci-agent.example/plan",
    });
    const source = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      payload: mergeRunnerContextReusePayload({
        runnerRoute: "docker", approvedPlan: { artifactId: artifact.id, planHash: artifact.planHash },
      }, runnerContextReuseEnabled("issue_plan", { source: "task", taskId: ancestor.id, projectId: 123, issueIid: 7 })),
    }));
    await store.updateTask(source.id, { status: "FAILED" });
    await store.approveIssuePlanArtifact({ artifactId: artifact.id, approvalNoteId: "approval", implementationTaskId: source.id });
    const preflight = vi.fn(async (_intent: { payload?: unknown }) => ({ admit: true as const, payload: {} }));
    const app = await createEnforceServerApp({
      config: createConfig(), store, queue,
      runner: createRunner() as unknown as DockerAgentRunner, launchGate: { preflight, resolvePreferredAgent: async () => undefined },
    });
    try {
      const response = await app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun` });
      expect(response.statusCode).toBe(200);
      const next = await store.getTask(response.json<{ taskId: string }>().taskId);
      const pin = { approvedPlan: { artifactId: artifact.id }, runnerContextReuse: { previous: { taskId: ancestor.id } } };
      expect(preflight.mock.calls[0]?.[0].payload).toMatchObject(pin);
      expect(next?.payload).toMatchObject(pin);
      expect(next?.payload).not.toHaveProperty("runnerRoute");
      await store.updateTask(next!.id, { status: "FAILED", completedAt: new Date(20_000).toISOString() });
      await store.createContextClearMarker({ projectId: 123, issueIid: 7, scope: "fix", actorUsername: "alice", gitlabNoteId: "clear" });
      const cold = await app.inject({ method: "POST", url: `/api/tasks/${next!.id}/rerun` });
      expect(cold.statusCode).toBe(200);
      const coldTask = await store.getTask(cold.json<{ taskId: string }>().taskId);
      const cleared = { runnerRoute: "docker", runnerContextReuse: { target: "issue_plan" } };
      expect(preflight.mock.calls[1]?.[0].payload).toMatchObject(cleared);
      expect(coldTask?.payload).toMatchObject(cleared);
      expect((coldTask?.payload as { runnerContextReuse: { previous?: unknown } }).runnerContextReuse.previous).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("reruns a task on a different agent when the body names one, and rejects unknown agents", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      payload: { object_kind: "issue", action: "update" },
    }));
    await store.updateTask(sourceTask.id, { status: "FAILED", completedAt: new Date(20_000).toISOString() });

    const bad = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
      headers: { origin: "http://localhost:8787" },
      payload: { agent: "gemini" },
    });
    expect(bad.statusCode).toBe(400);
    expect(queue.enqueue).not.toHaveBeenCalled();

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
      headers: { origin: "http://localhost:8787" },
      payload: { agent: "claude" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ taskId: string }>();
    // The agent override is the only difference; the trigger and payload copy over.
    expect(await store.getTask(body.taskId)).toMatchObject({
      trigger: "ISSUE_ASSIGNED_PLAN",
      agent: "claude",
      payload: sourceTask.payload,
    });

    await app.close();
  });

  it("dedupes generic rerun requests behind an active matching task", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createIssueInput());
    await store.updateTask(sourceTask.id, {
      status: "FAILED",
      completedAt: new Date(20_000).toISOString(),
      errorMessage: "plan generation failed",
    });
    const activeTask = await store.createTask(createIssueInput());

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/rerun`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string; deduped: boolean }>()).toEqual({
      status: "queued",
      taskId: activeTask.id,
      deduped: true,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects generic rerun requests for active tasks", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const task = await store.createTask(createIssueInput());

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/rerun`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: string }>()).toEqual({ error: "Task is still active" });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects rerunning a retired Docker terminal turn", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(), store, queue, runner: createRunner() as unknown as DockerAgentRunner,
    });
    try {
      const approvalId = "10000000-0000-4000-8000-000000000001";
      const source = await store.createTask(createReviewInput({
        trigger: "SESSION_ASK",
        command: { kind: "ask", message: `approved-terminal-turn=${approvalId}\nExplain the change` },
        triggerActor: { gitlabUserId: 42, username: "fixture" },
        payload: { runnerRoute: "docker", [DOCKER_LIVE_QUESTION_KEY]: {
          sourceTaskId: "original-review", sessionId: "owner-session", approvalId, digest: "a".repeat(64),
          gitlabUserId: 42, noteId: 21, noteDigest: "b".repeat(64), credentialId: "fixture-credential",
        } },
      }));
      await store.updateTask(source.id, { status: "COMPLETED", reportStatus: "REPORTED" });

      const response = await app.inject({ method: "POST", url: `/api/tasks/${source.id}/rerun` });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "终端选轮问答已停用" });
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect((await store.listTasks()).map(task => task.id)).toEqual([source.id]);
    } finally {
      await app.close();
    }
  });

  it("does not start a second rerun while the merge request already has active review work", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const sourceTask = await store.createTask(createReviewInput());
    await store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date(20_000).toISOString(),
    });
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-active" }));

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${sourceTask.id}/review`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: string; taskId: string }>()).toEqual({
      error: "Merge request review already active",
      taskId: activeTask.id,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("only reuses an active review rerun when its /review focus matches", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const reviewInput = (instruction: string) => createReviewInput({
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "diff", instruction },
      headSha: undefined,
      generation: undefined,
    });
    const permissions = await store.createTask(reviewInput("重点看权限"));
    await store.updateTask(permissions.id, { status: "COMPLETED", completedAt: new Date(20_000).toISOString() });
    const concurrency = await store.createTask({ ...reviewInput("重点看并发"), rerunReason: MANUAL_REVIEW_RERUN_REASON });

    const different = await app.inject({ method: "POST", url: `/api/tasks/${permissions.id}/review` });
    expect(different.statusCode).toBe(409);
    expect(different.json()).toEqual({ error: "Merge request review already active", taskId: concurrency.id });

    const samePermissions = await store.createTask({ ...reviewInput("重点看权限"), rerunReason: MANUAL_REVIEW_RERUN_REASON, dedupeSuffix: "second" });
    await store.updateTask(concurrency.id, { status: "COMPLETED", completedAt: new Date(30_000).toISOString() });
    const same = await app.inject({ method: "POST", url: `/api/tasks/${permissions.id}/review` });
    expect(same.statusCode).toBe(200);
    expect(same.json()).toMatchObject({ taskId: samePermissions.id, deduped: true });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects rerun requests for non-merge-request tasks", async () => {
    const store = new InMemoryStore();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/review`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string }>()).toEqual({ error: "Task is not a merge request task" });

    await app.close();
  });
});

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): Pick<DockerAgentRunner, "ensurePersistentContainer" | "stopPersistentContainer"> {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}

function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    generation: 1,
    ...patch,
  };
}

function createIssueInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      defaultBranch: "main",
    },
    issue: {
      iid: 7,
      title: "Plan rollout",
      state: "opened",
    },
    agent: "codex",
    payload: { object_kind: "issue" },
    ...patch,
  };
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "assignee",
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}
