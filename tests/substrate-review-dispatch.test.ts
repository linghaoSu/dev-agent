import { ActorCacheUnavailable } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import type { ReviewLaunchPlan } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { parseAgentTranscript, type Task } from "../packages/shared/src/index.ts";
import { describe, expect, it, vi } from "vitest";
import type { CodingAgentAddon } from "../apps/server/src/coding-agent-addons.ts";
import { createAddonRunnerSupport } from "../apps/server/src/launch-runner-support.ts";
import { assertReviewBrowserAllowed } from "../apps/server/src/review-visual-verification.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

import { REVIEW_VIEW_COMPARE_INPUT_DIR, REVIEW_VIEW_COMPARE_INPUT_FILE } from "../apps/server/src/prompt-contract.ts";
import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { buildReviewQuestionPrompt, withQuestionInstructions } from "../apps/server/src/review-question-prompt.ts";
import { captureNativeViewExplanation } from "../apps/server/src/runtime/substrate/view-explanation-input.ts";
import { extractPlanOutput } from "../apps/server/src/plan-artifacts.ts";
import { reviewTranscriptOutcome } from "../apps/server/src/reporter.ts";
import { SubstrateReviewDispatcher, substrateAssistantLog, substrateReviewLog } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { SubstrateReviewInput, SubstrateReviewReceipts, SubstrateReviewResult } from "../apps/server/src/runtime/substrate/review-receipt.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);
const project = { id: 42, pathWithNamespace: "sample/review-project" };
const task = { id: "task-1", project, trigger: "MR_ASSIGNED_REVIEW", agent: "codex", headSha: head, payload: {},
  mergeRequest: { iid: 7, targetBranch: "main" } } as Task;
const approval = { targetSha: head, status: "completed" as const, review: { changeSummary: "Pinned review", comments: [
  { category: "issue", severity: "high", title: "Review finding", body: "Do not lose the final block", path: "src/index.ts", line: 12 },
] } };
const liveMr = { source_branch: "topic", target_project_id: project.id, state: "opened", iid: 7, project_id: 42, source_project_id: 42, sha: head,
  target_branch: "main", diff_refs: { head_sha: head, base_sha: base } };

function fixture(options: { initialReviewBackend?: "docker" | "substrate"; projectEnvironmentRevision?: (id: number) => Promise<string | undefined>; usesPlaywright?: (task: Task) => boolean; allowViewGeneration?: boolean; allowRebase?: boolean; allowViewExplanation?: boolean; skillStore?: boolean; allowIssuePlan?: boolean; allowMrFixPlan?: boolean; allowApprovedMrImplementation?: boolean; allowApprovedIssueImplementation?: boolean; allowUpdatedReview?: boolean; claudeEnabled?: boolean; codingAgentAddons?: CodingAgentAddon[]; modelProvider?: "codex-native-oauth" | "openai-api-key-fixture" } = {}) {
  let staged: SubstrateReviewInput | undefined;
  const stageInput = vi.fn(async (_taskId: string, _owner: string, _runId: string, input: SubstrateReviewInput) => {
    staged = input;
    return true;
  });
  const receipts = { stageInput, gitCandidate: vi.fn<SubstrateReviewReceipts["gitCandidate"]>(), stagedInput: vi.fn(async () => staged), result: vi.fn(async (): Promise<SubstrateReviewResult | undefined> => approval) };
  const gitlab = {
    getMergeRequest: vi.fn(async () => liveMr),
    getProject: vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" })),
    getIssue: vi.fn(async () => ({ iid: 9, state: "opened" })),
    getBranchHeadSha: vi.fn(async (_projectId: number | string, _branch: string, _signal?: AbortSignal) => head),
  };
  const start = vi.fn();
  const plan = vi.fn(async (): Promise<ReviewLaunchPlan> => ({ atespace: "ci",
    actorTemplate: { atespace: "ci", name: "review-template" }, templateVersion: "v1", rules: [] }));
  const dispatcher = new SubstrateReviewDispatcher({ project, gitlabOrigin: "https://git.example.test", gitlab, ...options,
    receipts, actors: { start }, runs: { get: vi.fn(async () => undefined) },
    plan,
  });
  const prompt = vi.fn(async () => "Stable review prompt");
  return { dispatcher, receipts, gitlab, start, prompt, plan,
    review: () => dispatcher.dispatch(task, "owner", prompt, async () => undefined, new AbortController().signal) };
}

describe("opt-in native Substrate review dispatcher", () => {
  it.each(["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"] as const)("respects explicit Docker selection for %s only", trigger => {
    const { dispatcher } = fixture({ initialReviewBackend: "docker", modelProvider: "codex-native-oauth",
      allowRebase: true, allowUpdatedReview: true });
    const initial = { ...task, trigger };
    expect(dispatcher.requiresInitialReview(initial)).toBe(false);
    expect(dispatcher.supports(initial)).toBe(false);
    expect(dispatcher.requiresAddonRoute({ ...initial, agent: "addon-agy" })).toBe(false);
    expect(dispatcher.requiresRebase({ ...task, trigger: "CI_COMMITS" })).toBe(true);
    expect(dispatcher.requiresUpdatedReview({ ...task, trigger: "MR_UPDATED_REVIEW" })).toBe(true);
    const native = fixture().dispatcher;
    expect(native.requiresInitialReview(initial)).toBe(true);
    const docker = { ...initial, payload: { runnerRoute: "docker" } };
    expect(native.requiresInitialReview(docker)).toBe(false);
    expect(native.supports(docker)).toBe(false);
  });

  it.each(["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"] as const)("recovers a claimed %s after new reviews move to Docker", async trigger => {
    const store = new InMemoryStore();
    const pending = await store.createTask({ project, trigger, agent: "codex", headSha: head, payload: {},
      mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" } });
    const now = Date.now();
    const claim = { taskId: pending.id, workerPhase: "PREPARING" as const, substrateReview: true };
    const original = await store.claimProcessTask({ ...claim, runOwner: "original",
      now: new Date(now).toISOString(), claimUntil: new Date(now + 60_000).toISOString() });
    const { dispatcher, receipts, prompt, start } = fixture({ initialReviewBackend: "docker" });
    expect(dispatcher.requiresInitialReview(pending)).toBe(false);
    expect(dispatcher.requiresInitialReview(original!)).toBe(true);
    const recovered = await store.claimProcessTask({ ...claim, runOwner: "replacement",
      now: new Date(now + 61_000).toISOString(), claimUntil: new Date(now + 121_000).toISOString() });
    receipts.stagedInput.mockResolvedValue({ baseSha: base, targetSha: head, targetBranch: "main",
      repositoryUrl: "https://git.example.test/sample/review-project.git", prompt: "original" });
    await expect(dispatcher.dispatch(recovered!, "replacement", prompt, async () => undefined, new AbortController().signal))
      .resolves.toEqual(approval);
    expect(receipts.result).toHaveBeenCalledWith(pending.id, pending.id);
    expect(prompt).not.toHaveBeenCalled();
    expect(receipts.stageInput).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("identifies the stage when the dispatch deadline interrupts result polling", async () => {
    const { dispatcher, receipts, start, prompt, plan } = fixture();
    plan.mockResolvedValue({ atespace: "ci", actorTemplate: { atespace: "ci", name: "ordinary" },
      templateVersion: "v1", rules: [], refreshAfterStore: true });
    receipts.result.mockResolvedValue(undefined);
    start.mockResolvedValue({ progress: { state: "running" } });
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const messages: string[] = [];
    try {
      await expect(dispatcher.dispatch(task, "owner", prompt, async () => undefined, new AbortController().signal,
        undefined, undefined, undefined, undefined, undefined, async message => {
          messages.push(message);
          if (message.includes("等待沙箱返回结果")) deadline.abort(new DOMException("timeout", "TimeoutError"));
        })).rejects.toThrow(/超过 30 分钟总时限.*等待沙箱返回结果.*本阶段.*累计/);
      expect(timeout).toHaveBeenCalledWith(30 * 60_000);
      expect(messages.map(message => message.split("（")[0])).toEqual([
        "Substrate 准备任务输入", "Substrate 准备沙箱", "Substrate 未取得依赖缓存，准备启动普通沙箱", "Substrate 等待沙箱返回结果",
      ]);
    } finally { timeout.mockRestore(); }
  });

  it("reports manager readiness transitions while waiting for sandbox results", async () => {
    const { dispatcher, receipts, start, prompt, plan } = fixture();
    const runs = { get: vi.fn().mockResolvedValue({ progress: { state: "running" } }) };
    const waitDiagnostics = vi.fn()
      .mockResolvedValueOnce({ managerReady: false })
      .mockResolvedValueOnce({ managerReady: true });
    const enhanced = new SubstrateReviewDispatcher({
      ...(dispatcher as unknown as { deps: ConstructorParameters<typeof SubstrateReviewDispatcher>[0] }).deps,
      runs,
      receipts: { ...receipts, waitDiagnostics },
    });
    receipts.result
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ targetSha: task.headSha!, status: "completed", review: { comments: [] } });
    const messages: string[] = [];
    const result = await enhanced.dispatch(task, "owner", prompt, async () => undefined, new AbortController().signal,
      undefined, undefined, undefined, undefined, undefined, async message => { messages.push(message); });
    expect(result.status).toBe("completed");
    expect(start).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    expect(messages.some(m => m.includes("等待沙箱返回结果") && m.includes("Manager 尚未就绪"))).toBe(true);
    expect(messages.some(m => m.includes("等待沙箱返回结果") && m.includes("Manager 已就绪"))).toBe(true);
  });

  it("suppresses repeated Manager-ready heartbeats while live sandbox activity is arriving", async () => {
    const { dispatcher, receipts, prompt } = fixture();
    const runs = { get: vi.fn().mockResolvedValue({ progress: { state: "running" } }) };
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      const current = now;
      now += 65_000;
      return current;
    });
    const waitDiagnostics = vi.fn().mockImplementation(async () => ({
      managerReady: true,
      lastActivityAt: new Date(now - 5_000),
    }));
    const enhanced = new SubstrateReviewDispatcher({
      ...(dispatcher as unknown as { deps: ConstructorParameters<typeof SubstrateReviewDispatcher>[0] }).deps,
      runs,
      receipts: { ...receipts, waitDiagnostics },
    });
    receipts.result
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ targetSha: task.headSha!, status: "completed", review: { comments: [] } });
    const messages: string[] = [];
    try {
      const result = await enhanced.dispatch(task, "owner", prompt, async () => undefined, new AbortController().signal,
        undefined, undefined, undefined, undefined, undefined, async message => { messages.push(message); });
      expect(result.status).toBe("completed");
      expect(messages.filter(m => m.includes("Manager 已就绪"))).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("fails fast when the sandbox Manager never registers managerKey within the startup window", async () => {
    const { dispatcher, receipts, prompt } = fixture();
    const runs = { get: vi.fn().mockResolvedValue({ progress: { state: "running" } }) };
    const waitDiagnostics = vi.fn().mockResolvedValue({ managerReady: false });
    const enhanced = new SubstrateReviewDispatcher({
      ...(dispatcher as unknown as { deps: ConstructorParameters<typeof SubstrateReviewDispatcher>[0] }).deps,
      runs,
      receipts: { ...receipts, waitDiagnostics },
    });
    receipts.result.mockResolvedValue(undefined);
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      const current = now;
      now += 65_000;
      return current;
    });
    try {
      await expect(enhanced.dispatch(task, "owner", prompt, async () => undefined, new AbortController().signal))
        .rejects.toThrow(/Substrate 沙箱 Manager 启动超时.*未注册 managerKey/);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not start a fallback review after a long wait on a now closed MR", async () => {
    const { plan, receipts, gitlab, review, start } = fixture();
    receipts.result.mockResolvedValue(undefined);
    plan.mockImplementationOnce(async () => {
      gitlab.getMergeRequest.mockResolvedValue({ ...liveMr, state: "closed" });
      return { atespace: "ci", actorTemplate: { atespace: "ci", name: "ordinary" },
        templateVersion: "v1", rules: [], refreshAfterStore: true };
    });
    await expect(review()).rejects.toThrow("no longer matches");
    expect(start).not.toHaveBeenCalled();
  });

  it("falls back once on Tag expiry before reservation", async () => {
    const { plan, receipts, start, review } = fixture();
    plan.mockResolvedValueOnce({ atespace: "ci", actorTemplate: { atespace: "ci", name: "prepared" },
      templateVersion: "v2", rules: [], sourceCache: { cacheKey: "cache", atespace: "ci", name: "tag", uid: "uid" } });
    receipts.result.mockImplementation(async () => start.mock.calls.length >= 2 ? approval : undefined);
    start.mockRejectedValueOnce(new ActorCacheUnavailable()).mockResolvedValueOnce({ progress: { state: "running" } });
    await expect(review()).resolves.toEqual(approval);
    expect(start.mock.calls.map(([selected]) => selected.actorTemplate.name)).toEqual(["prepared", "review-template"]);
  });

  it("reports actual capacity waits while retrying the same run and clears the wait after readiness", async () => {
    const { dispatcher, receipts, start, prompt } = fixture();
    receipts.result.mockImplementation(async () => start.mock.calls.length === 3 ? approval : undefined);
    start.mockResolvedValueOnce({ progress: { state: "starting" }, capacityWait: true })
      .mockResolvedValueOnce({ progress: { state: "starting" }, capacityWait: true })
      .mockResolvedValueOnce({ progress: { state: "running" } });
    const change = vi.fn(async (_waiting: boolean) => undefined);
    const signal = new AbortController().signal;
    const logs: string[] = [];
    await expect(dispatcher.dispatch(task, "owner", prompt, async () => undefined, signal,
      undefined, undefined, undefined, undefined, change, async message => {
        logs.push(message);
        throw new Error("log unavailable");
      })).resolves.toEqual(approval);
    expect(logs.filter(message => message.startsWith("Substrate 等待 Worker 容量"))).toHaveLength(1);
    expect(logs.at(-1)).toContain("校验返回结果");
    expect(change.mock.calls).toEqual([[true], [true], [false], [false]]);
    expect(start.mock.calls.map(([plan]) => plan.runId)).toEqual([task.id, task.id, task.id]);
  }, 8_000);

  it("stops issuing resume attempts when a confirmed wait is cancelled", async () => {
    const { dispatcher, receipts, start, prompt } = fixture();
    receipts.result.mockResolvedValue(undefined);
    start.mockResolvedValue({ progress: { state: "starting" }, capacityWait: true });
    const cancellation = new AbortController();
    const wait = vi.fn(async (waiting: boolean) => {
      if (waiting) cancellation.abort();
    });
    await expect(dispatcher.dispatch(task, "owner", prompt, async () => undefined, cancellation.signal,
      undefined, undefined, undefined, undefined, wait)).rejects.toHaveProperty("name", "AbortError");
    expect(start).toHaveBeenCalledOnce();
    expect(wait.mock.calls).toEqual([[true]]);
  });

  it("binds the exact GitLab input and uses the saved receipt without restaging on reclaim", async () => {
    const { dispatcher, receipts, prompt, start, review } = fixture();
    expect(dispatcher.supports(task)).toBe(true);
    expect(dispatcher.supports({ ...task, project: { ...project, id: 43 } })).toBe(false);
    expect(dispatcher.supports({ ...task, agent: "claude" })).toBe(false);
    expect(dispatcher.supports({ ...task, trigger: "MR_UPDATED_REVIEW" })).toBe(false);
    await expect(review()).resolves.toEqual(approval);
    expect(receipts.stageInput).toHaveBeenCalledWith(task.id, "owner", task.id, {
      baseSha: base, targetBranch: "main", targetSha: head,
      prompt: "Stable review prompt", repositoryUrl: "https://git.example.test/sample/review-project.git",
    });
    await expect(review()).resolves.toEqual(approval);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("waits for a delayed SLASH_REVIEW result and reclaims it without a second start", async () => {
    const { dispatcher, receipts, prompt, start } = fixture();
    const review: Task = { ...task, trigger: "SLASH_REVIEW" };
    receipts.result.mockResolvedValueOnce(undefined);
    start.mockResolvedValue({ progress: { state: "running" } });
    for (const owner of ["first", "replacement"]) {
      await expect(dispatcher.dispatch(review, owner, prompt, async () => undefined, new AbortController().signal))
        .resolves.toEqual(approval);
    }
    expect(receipts.stageInput).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][0]).toMatchObject({ taskId: task.id, runId: task.id, targetSha: head });
  });

  it("pins browser delivery on the original Playwright input only", async () => {
    for (const enabled of [false, true]) {
      const usesPlaywright = vi.fn(() => enabled);
      const { receipts, review } = fixture({ usesPlaywright });
      await review();
      usesPlaywright.mockReturnValue(!enabled);
      await review();
      expect(usesPlaywright).toHaveBeenCalledTimes(1);
      expect(receipts.stageInput).toHaveBeenCalledTimes(1);
      expect(receipts.stageInput.mock.calls[0][3].browserArtifactsVersion).toBe(enabled ? 1 : undefined);
    }
  });

  it("rechecks a staged browser review before launch but can read an existing receipt after revocation", async () => {
    const { dispatcher, receipts, prompt, start } = fixture({ usesPlaywright: () => true });
    const signal = new AbortController().signal;
    const launches = vi.fn();
    receipts.stagedInput.mockResolvedValue({ baseSha: base, targetSha: head, targetBranch: "main",
      repositoryUrl: "https://git.example.test/sample/review-project.git", prompt: "synthetic", browserArtifactsVersion: 1 });
    receipts.result.mockResolvedValueOnce(undefined);
    start.mockImplementation(async (_plan, _signal, checkOwner) => {
      await checkOwner();
      launches();
    });
    const check = vi.fn(async (phase?: "review-browser-start") => {
      if (phase === "review-browser-start") throw new Error("revoked");
    });
    await expect(dispatcher.dispatch(task, "first", prompt, check, signal)).rejects.toThrow("revoked");
    await expect(dispatcher.dispatch(task, "replacement", prompt, check, signal)).resolves.toEqual(approval);
    expect(launches).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
    expect(receipts.stageInput).not.toHaveBeenCalled();
  });

  it("only accepts the bound public answer for a native public question", async () => {
    const { dispatcher, receipts, prompt } = fixture({ modelProvider: "codex-native-oauth" });
    const question: Task = { ...task, trigger: "SESSION_ASK", triggerActor: { gitlabUserId: 9, username: "guest", email: "g@example.test" },
      command: { kind: "ask", message: "Why?" }, payload: { runnerSubstrateReview: true,
        axPublicMrQuestion: { reviewTaskId: "review", noteId: 1, credentialId: "owner", gitlabUserId: 9 },
        providerRequest: { credentialId: "owner" } } };
    expect(dispatcher.supports(question)).toBe(true);
    expect(dispatcher.supports({ ...question, privateReviewQuestion: true })).toBe(false);
    expect(dispatcher.supports({ ...question, triggerActor: undefined })).toBe(false);
    const marker = "QA-27A";
    const evidence = buildReviewQuestionPrompt("Why?", '{"files":[]}', '{"notes":[]}', '{"answer":"Earlier reply"}');
    prompt.mockResolvedValue(buildPromptWithComposition(question, [], undefined, undefined, undefined, [], {
      projectPrompt: "Use reference " + marker, promptLanguage: "en", axAskEvidencePrompt: evidence,
    }).prompt);
    const run = () => dispatcher.dispatch(question, "owner", prompt, async () => undefined, new AbortController().signal);
    await expect(run()).rejects.toThrow("pinned output kind");
    const staged = receipts.stageInput.mock.calls[0]![3];
    expect(staged.outputKind).toBe("public-answer");
    expect(/project-run|playwright|Task browser contract:/i.test(staged.prompt)).toBe(false);
    expect(staged.prompt).toBe(withQuestionInstructions(evidence, undefined, "en"));
    const answer = { targetSha: head, status: "answered" as const, markdown: staged.prompt.includes(marker) ? marker : "Answer" };
    receipts.result.mockResolvedValueOnce(answer);
    await expect(run()).resolves.toEqual(answer);
    expect(substrateAssistantLog(answer.markdown, question.id)).not.toContain(marker);
  });

  it("supplies a live review claim guard to Actor recovery", async () => {
    const { receipts, start, review } = fixture();
    receipts.result.mockResolvedValueOnce(undefined);
    start.mockImplementationOnce(async (_plan, _signal, assertOwner: () => Promise<void>) => {
      await assertOwner();
      receipts.stagedInput.mockResolvedValueOnce(undefined);
      await assertOwner();
    });

    await expect(review()).rejects.toThrow("Substrate review cannot start without its active task claim");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["addon-ink", "substrateAnthropicImage", "claude-apikey"],
    ["addon-agy", "substrateGeminiImage", "gemini-apikey"],
  ] as const)("pins %s to the deployed project even when no compatible image is available", (agent, field, gateway) => {
    const slash: Task = { ...task, agent, trigger: "SLASH_REVIEW", payload: { providerRequest: { agent } } };
    const { dispatcher } = fixture({ modelProvider: "codex-native-oauth", codingAgentAddons: [
      { id: agent, displayName: agent, login: ["apikey"], image: "example.org/cli@sha256:" + "a".repeat(64),
        [field]: "example.org/review@sha256:" + "b".repeat(64) },
    ] });
    expect(dispatcher.supports(slash)).toBe(true);
    expect(dispatcher.modelProviderFor(slash)).toBe(gateway);
    expect(dispatcher.supports({ ...task, agent })).toBe(true);
    expect(dispatcher.supports({ ...task, agent, trigger: "MR_UPDATED_REVIEW" })).toBe(false);
    const disabled = fixture({ modelProvider: "codex-native-oauth" }).dispatcher;
    expect(disabled.requiresInitialReview(slash)).toBe(true);
    expect(disabled.supports(slash)).toBe(false);
    expect(dispatcher.supports({ ...task, agent: "addon-pen" })).toBe(false);
  });

  it.each([
    ["addon-ink", "substrateAnthropicImage"],
    ["addon-agy", "substrateGeminiImage"],
  ] as const)("checks the same %s request on Docker and native project routes without switching agent", async (agent, field) => {
    const entry: CodingAgentAddon = { id: agent, displayName: "Ink", image: "example.org/cli@sha256:" + "a".repeat(64), login: ["apikey"] };
    const native: CodingAgentAddon = { ...entry, [field]: "example.org/review@sha256:" + "b".repeat(64) };
    const { dispatcher, start } = fixture({ codingAgentAddons: [native], modelProvider: "codex-native-oauth",
      allowApprovedMrImplementation: true, allowUpdatedReview: true, allowMrFixPlan: true });
    const config = { codingAgentAddons: [native] };
    const docker = createAddonRunnerSupport(config);
    const substrate = createAddonRunnerSupport(config, dispatcher);
    const slash = { ...task, agent, trigger: "SLASH_REVIEW" as const, payload: { providerRequest: { agent } } };
    for (const support of [docker, substrate]) {
      expect(await support(slash)).toEqual({ status: "supported" });
      expect(await support({ ...task, agent })).toEqual({ status: "supported" });
      expect(await support({ ...task, agent: "addon-removed" })).toMatchObject({ status: "rejected" });
    }
    for (const trigger of ["MR_UPDATED_REVIEW", "MR_FIX_PLAN", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "SLASH_FIX"] as const) {
      const request = { ...task, agent, trigger };
      expect(await docker(request)).toEqual({ status: "supported" });
      expect(await substrate(request)).toMatchObject({ status: "rejected", reason: expect.stringContaining("Substrate") });
      expect(await substrate({ ...request, project: { ...project, id: 17 } })).toEqual({ status: "supported" });
      expect(request.agent).toBe(agent);
    }
    const missing = createAddonRunnerSupport({ codingAgentAddons: [entry] }, dispatcher);
    expect(await missing(slash)).toMatchObject({ status: "rejected", reason: expect.stringContaining("镜像") });
    const integrated = createAddonRunnerSupport({ ...config, integrationParams: { API_TEST_URL: "synthetic" } }, dispatcher);
    expect(await integrated(slash)).toMatchObject({ status: "rejected", reason: expect.stringContaining("集成环境") });
    expect(await substrate({ ...slash, payload: { providerRequest: { agent, credentialId: "untrusted" } } }))
      .toMatchObject({ status: "rejected", reason: expect.stringContaining("上下文") });
    expect(start).not.toHaveBeenCalled();
  });

  it("allows only a matching explicit agent on a native slash review", () => {
    const { dispatcher } = fixture({ claudeEnabled: true, allowUpdatedReview: true, modelProvider: "codex-native-oauth" });
    const slash: Task = { ...task, trigger: "SLASH_REVIEW", payload: { providerRequest: { agent: "codex" } } };
    expect(dispatcher.supports(slash)).toBe(true);
    expect(dispatcher.supports({ ...slash, headSha: undefined })).toBe(false);
    expect(dispatcher.supports({ ...slash, trigger: "MR_ASSIGNED_REVIEW" })).toBe(false);
    expect(dispatcher.supports({ ...slash, trigger: "MR_UPDATED_REVIEW" })).toBe(false);
    const claude: Task = { ...slash, agent: "claude", payload: { providerRequest: { agent: "claude" } } };
    expect(dispatcher.supports(claude)).toBe(true);
    expect(fixture().dispatcher.supportsScope(claude)).toBe(false);
    for (const providerRequest of [
      {}, { agent: "claude" }, { agent: "codex", model: "custom" }, { agent: "codex", effort: "high" },
      { agent: "codex", credentialId: "owner" }, { agent: "codex", provider: "other" }, { agent: "codex", extra: true },
    ]) {
      expect(dispatcher.supportsScope({ ...slash, payload: { providerRequest } })).toBe(false);
    }
  });

  it("admits configured Claude reviews while retaining Codex-only updated reviews and plans", () => {
    const { dispatcher } = fixture({ claudeEnabled: true, allowUpdatedReview: true, allowMrFixPlan: true,
      allowIssuePlan: true, modelProvider: "codex-native-oauth" });
    const claude = { ...task, agent: "claude" } as const;
    expect(dispatcher.supports(claude)).toBe(true);
    expect(dispatcher.supports({ ...claude, trigger: "SLASH_REVIEW" })).toBe(true);
    expect(dispatcher.modelProviderFor(claude)).toBe("claude-apikey");
    expect(dispatcher.modelProviderFor(task)).toBe("codex-native-oauth");
    for (const trigger of ["MR_UPDATED_REVIEW", "MR_FIX_PLAN"] as const) {
      expect(dispatcher.supports({ ...task, trigger })).toBe(true);
      expect(dispatcher.supports({ ...claude, trigger })).toBe(false);
    }
    const issue = { ...task, trigger: "ISSUE_ASSIGNED_PLAN", headSha: undefined, mergeRequest: undefined,
      issue: { iid: 9, title: "Add export" } } as Task;
    expect(dispatcher.supports(issue)).toBe(true);
    expect(dispatcher.supports({ ...issue, agent: "claude" })).toBe(false);
  });

  it("refuses a newer GitLab head immediately before returning a receipt for writeback", async () => {
    const { gitlab, start, review } = fixture();
    gitlab.getMergeRequest.mockResolvedValueOnce(liveMr).mockResolvedValueOnce(liveMr)
      .mockResolvedValueOnce({ ...liveMr, diff_refs: { ...liveMr.diff_refs, head_sha: "c".repeat(40) } });
    await expect(review()).rejects.toThrow("no longer matches the pinned Substrate review");
    expect(start).not.toHaveBeenCalled();
  });

  it("passes the Actor review through the existing GitLab reporter's transcript grammar", () => {
    const transcript = parseAgentTranscript([{ stream: "stdout", message: substrateReviewLog(approval.review, task.id),
      timestamp: "2026-12-11T00:00:00.000Z" }]);
    const outcome = reviewTranscriptOutcome(transcript, true);
    expect(outcome.extraction.comments).toHaveLength(1);
    expect(outcome.extraction.comments[0]).toMatchObject({ location: { path: "src/index.ts", line: 12 }, body: "Do not lose the final block" });
  });
});


describe("native approved MR dispatch", () => {
  it("rejects a moved source branch even when GitLab still returns the approved diff", async () => {
    const { dispatcher, receipts, gitlab, prompt, start } = fixture({ allowApprovedMrImplementation: true, modelProvider: "codex-native-oauth" });
    const approved = { ...task, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", generation: 1,
      mergeRequest: { ...task.mergeRequest!, sourceBranch: "topic" }, approvalActor: { gitlabUserId: 77, username: "approver" },
      payload: { approvedPlan: { artifactId: "approved-record", planHash: "f".repeat(64), approvalNoteId: "42" } } } as Task;
    gitlab.getBranchHeadSha.mockResolvedValue(base);
    await expect(dispatcher.dispatch(approved, "owner", prompt, async () => undefined, new AbortController().signal))
      .rejects.toThrow("source branch no longer matches");
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledWith(project.id, "topic");
    expect(prompt).not.toHaveBeenCalled();
    expect(receipts.stageInput).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("stages the exact approval for a direct MR and retrieves only its live signed candidate", async () => {
    const { dispatcher, receipts, gitlab, prompt, start } = fixture({ allowApprovedMrImplementation: true, modelProvider: "codex-native-oauth" });
    const approvedPlan = { artifactId: "approved-record", planHash: "f".repeat(64), approvalNoteId: "42" };
    const approved = { ...task, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", generation: 1,
      mergeRequest: { ...task.mergeRequest!, sourceBranch: "topic" }, approvalActor: { gitlabUserId: 77, username: "approver" },
      payload: { approvedPlan } } as Task;
    const direct = { ...liveMr, source_branch: "topic", target_project_id: project.id };
    gitlab.getMergeRequest.mockResolvedValue(direct);
    expect(fixture().dispatcher.supports(approved)).toBe(false);
    expect(dispatcher.requiresApprovedMrImplementation(approved)).toBe(true);
    expect(dispatcher.supports({ ...approved, approvalActor: undefined })).toBe(false);
    expect(dispatcher.supports({ ...approved, project: { ...project, id: 77 } })).toBe(false);
    const candidate = { targetSha: head, baseSha: head, candidateSha: "c".repeat(40), candidateTree: "d".repeat(40),
      bundleSha256: "e".repeat(64), bytes: Uint8Array.from([1, 2]) };
    receipts.gitCandidate.mockResolvedValueOnce(undefined).mockResolvedValue(candidate);
    const dispatch = () => dispatcher.dispatch(approved, "owner", prompt, async () => undefined, new AbortController().signal);
    await expect(dispatch()).resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    expect(receipts.stageInput).toHaveBeenCalledWith(approved.id, "owner", approved.id, expect.objectContaining({
      outputKind: "approved-mr-implementation", targetSha: head, baseSha: head, sourceBranch: "topic",
      approvedPlan: { ...approvedPlan, approverUserId: 77 },
    }));
    gitlab.getMergeRequest.mockResolvedValue({ ...direct, sha: candidate.candidateSha,
      diff_refs: { ...direct.diff_refs, head_sha: candidate.candidateSha } });
    gitlab.getMergeRequest.mockClear();
    await expect(dispatch()).resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    expect(gitlab.getMergeRequest).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });
});

describe("native approved Issue dispatch", () => {
  it("pins the Issue candidate to the approved plan without advertising a writable source branch", async () => {
    const { dispatcher, receipts, prompt, start } = fixture({ allowApprovedIssueImplementation: true, modelProvider: "codex-native-oauth" });
    const approvedPlan = { artifactId: "approved-record", planHash: "f".repeat(64), approvalNoteId: "42" };
    const approved = { ...task, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", issue: { iid: 9, title: "Fixture" },
      mergeRequest: undefined, approvalActor: { gitlabUserId: 77, username: "approver" },
      payload: { approvedPlan, substrateIssueBranch: "main" } } as Task;
    const candidate = { targetSha: head, baseSha: head, candidateSha: "c".repeat(40), candidateTree: "d".repeat(40),
      bundleSha256: "e".repeat(64), bytes: Uint8Array.from([1, 2]) };
    receipts.gitCandidate.mockResolvedValueOnce(undefined).mockResolvedValue(candidate);
    expect(dispatcher.supports({ ...approved, headSha: undefined })).toBe(true);
    expect(dispatcher.supports({ ...approved, approvalActor: undefined })).toBe(false);
    await expect(dispatcher.dispatch(approved, "owner", prompt, async () => undefined, new AbortController().signal))
      .resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    expect(receipts.stageInput).toHaveBeenCalledWith(approved.id, "owner", approved.id, {
      outputKind: "approved-issue-implementation", targetSha: head, baseSha: head, targetBranch: "main",
      issueIid: 9, approvedPlan: { ...approvedPlan, approverUserId: 77 }, prompt: "Stable review prompt",
      repositoryUrl: "https://git.example.test/sample/review-project.git",
    });
    expect(start).not.toHaveBeenCalled();
  });
});

describe("native initial MR repair plan", () => {
  const initial = { ...task, trigger: "MR_FIX_PLAN" } as const;

  it.each([false, true])("dispatches a slash fix plan with explicit agent %s", async explicit => {
    const { dispatcher, receipts, prompt } = fixture({ allowMrFixPlan: true, modelProvider: "codex-native-oauth" });
    const payload = { ...(explicit ? { providerRequest: { agent: "codex" } } : {}),
      runnerContextReuse: { inheritContext: true, target: "mr_fix_plan" } };
    const plan = { ...initial, command: { kind: "fix", ...(explicit ? { agent: "codex" } : {}), instruction: "Repair total" },
      payload } as Task;
    const result = { targetSha: head, status: "planned" as const, markdown: "# Repair total" };
    receipts.result.mockResolvedValue(result);
    expect(() => dispatcher.assertPlanPrerequisites(plan, false)).not.toThrow();
    await expect(dispatcher.dispatch(plan, "owner", prompt, async () => undefined, new AbortController().signal))
      .resolves.toEqual(result);
    expect(receipts.stageInput).toHaveBeenCalledWith(plan.id, "owner", plan.id,
      expect.objectContaining({ outputKind: "mr-fix-plan", targetSha: head }));
    for (const providerRequest of [{ agent: "claude" }, { agent: "codex", model: "custom" }, { provider: "custom" }]) {
      const override = { ...plan, payload: { ...payload, providerRequest } };
      expect(() => dispatcher.assertPlanPrerequisites(override, false)).toThrow(/selected Codex OAuth provider/);
    }
  });

  it("requires explicit project and OAuth mode and keeps revisions and implementation separate", () => {
    expect(fixture().dispatcher.supports(initial)).toBe(false);
    expect(fixture({ allowMrFixPlan: true, modelProvider: "openai-api-key-fixture" }).dispatcher.supports(initial)).toBe(false);
    const native = fixture({ allowMrFixPlan: true, modelProvider: "codex-native-oauth" }).dispatcher;
    expect(native.supports(initial)).toBe(true);
    expect(native.supports({ ...initial, trigger: "MR_FIX_PLAN_REVISED" })).toBe(false);
    expect(native.supports({ ...initial, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" })).toBe(false);
    expect(native.supports({ ...initial, trigger: "CI_REBASE" })).toBe(false);
  });

  it("admits only revision requests whose previous source can be handed over as pinned text", () => {
    const dispatcher = fixture({ allowMrFixPlan: true, modelProvider: "codex-native-oauth" }).dispatcher;
    const previous = { source: "plan_artifact", projectId: project.id, mergeRequestIid: 7,
      headSha: head, generation: 1, planHash: "plan-hash", taskId: "previous-task", artifactId: "artifact" };
    const command = { kind: "plan", action: "revise", feedback: "Include a rollout guard" } as const;
    const revision = (pin: typeof previous & { sessionId?: string }) => ({
      ...initial, trigger: "MR_FIX_PLAN_REVISED" as const, command,
      payload: { runnerContextReuse: { inheritContext: true, target: "mr_fix_plan", previous: pin } },
    });
    expect(dispatcher.supports(revision(previous))).toBe(true);
    expect(dispatcher.supports(revision({ ...previous, headSha: base }))).toBe(false);
    expect(dispatcher.supports(revision({ ...previous, projectId: 43 }))).toBe(false);
    expect(dispatcher.supports(revision({ ...previous, sessionId: "previous-codex-session" }))).toBe(false);
    const missing = { ...revision(previous), payload: { runnerContextReuse: { inheritContext: true, target: "mr_fix_plan" } } };
    expect(dispatcher.requiresPlan(missing)).toBe(true);
    expect(dispatcher.supports(missing)).toBe(false);
    expect(() => dispatcher.assertPlanPrerequisites(missing, false)).toThrow(/context or fixed target/);

    const without = { ...revision(previous), payload: { runnerContextReuse: {
      inheritContext: false, target: "mr_fix_plan", disabledReason: "no_inherit_context_flag",
    } } };
    expect(dispatcher.supports(without)).toBe(true);
  });

  it("feeds signed text into the existing plan parser without wrapping it as review JSON", () => {
    const markdown = "# MR Fix Plan: Empty list\n\n## Atomic tasks\n\n- Handle the empty list.";
    expect(extractPlanOutput([{ stream: "stdout", message: substrateAssistantLog(markdown, initial.id),
      timestamp: "2026-12-11T00:00:00.000Z" }])).toContain("Handle the empty list.");
  });
});


describe("native initial Issue plan", () => {
  const issue = { ...task, headSha: undefined, mergeRequest: undefined, trigger: "ISSUE_ASSIGNED_PLAN",
    issue: { iid: 9, title: "Add export" } } as Task;
  const agent = "addon-agy";
  const agy = { id: agent, displayName: "AGY", login: ["interactive"], operations: ["review"],
    image: "example.test/agy@sha256:" + "1".repeat(64), substrateGeminiImage: "example.test/plan@sha256:" + "2".repeat(64) } satisfies CodingAgentAddon;
  const explicit = { ...issue, agent, command: { kind: "issue-plan", agent },
    payload: { providerRequest: { agent } } } satisfies Task;

  it("limits AGY to explicitly requested OAuth Issue plans on the configured project", () => {
    const options = { allowIssuePlan: true, modelProvider: "codex-native-oauth" as const, codingAgentAddons: [agy] };
    const { dispatcher } = fixture(options);
    expect(dispatcher.requiresAddonRoute(explicit)).toBe(true);
    expect(dispatcher.requiresPlan(explicit)).toBe(true);
    expect(dispatcher.supports(explicit)).toBe(true);
    expect(() => dispatcher.assertPlanPrerequisites(explicit, false)).not.toThrow();
    expect(dispatcher.supports({ ...explicit, command: undefined })).toBe(false);
    expect(dispatcher.supports({ ...explicit, payload: {} })).toBe(false);
    expect(dispatcher.supports({ ...explicit, payload: { providerRequest: { agent, model: "other" } } })).toBe(false);
    expect(dispatcher.supports({ ...explicit, trigger: "ISSUE_PLAN_REVISED" })).toBe(false);
    expect(dispatcher.supports({ ...explicit, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION" })).toBe(false);
    expect(dispatcher.supports({ ...explicit, project: { ...project, id: 17 } })).toBe(false);
    expect(fixture({ ...options, allowIssuePlan: false }).dispatcher.supports(explicit)).toBe(false);
    expect(fixture({ ...options, codingAgentAddons: [{ ...agy, login: ["apikey"] }] }).dispatcher.supports(explicit)).toBe(false);
  });

  it("admits a first revision and pinned Issue text without relaxing the provider or target", () => {
    const { dispatcher } = fixture({ allowIssuePlan: true, modelProvider: "codex-native-oauth" });
    const context = { target: "issue_plan", inheritContext: true };
    const revise = { ...issue, trigger: "ISSUE_PLAN_REVISED", command: { kind: "plan", action: "revise", feedback: "Add rollback" },
      payload: { runnerContextReuse: context } } as Task;
    expect(dispatcher.supports(revise)).toBe(true);
    const pinned = { source: "task", taskId: "earlier", projectId: project.id, issueIid: issue.issue!.iid };
    const withHistory = (previous: unknown) => ({ ...revise, payload: { runnerContextReuse: { ...context, previous } } });
    expect(dispatcher.supports(withHistory(pinned))).toBe(true);
    for (const previous of [{}, { ...pinned, projectId: 99 }, { ...pinned, issueIid: 77 },
      { ...pinned, mergeRequestIid: 1 }, { ...pinned, sessionId: "foreign" }, { ...pinned, source: "plan_artifact" }]) {
      expect(dispatcher.supports(withHistory(previous))).toBe(false);
    }
    for (const providerRequest of [{ agent: "claude" }, { agent: "codex", credentialId: "other" }, { provider: "custom" }]) {
      expect(() => dispatcher.assertPlanPrerequisites({ ...revise, payload: { runnerContextReuse: context, providerRequest } }, false))
        .toThrow(/selected Codex OAuth provider/);
    }
  });

  it.each([issue, explicit])("pins the project default branch and reuses the same $agent Issue receipt", async source => {
    const { dispatcher, receipts, gitlab, prompt } = fixture({ allowIssuePlan: true, modelProvider: "codex-native-oauth", codingAgentAddons: [agy] });
    expect(fixture().dispatcher.supports(issue)).toBe(false);
    expect(dispatcher.supports(source)).toBe(true);
    const signal = new AbortController().signal;
    const pinned = await dispatcher.resolveIssueHead(source, signal);
    expect(pinned).toEqual({ targetBranch: "main", targetSha: head });
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledWith(project.id, "main");
    const prepared = { ...source, headSha: pinned.targetSha, payload: { ...source.payload as object, substrateIssueBranch: pinned.targetBranch } };
    const result = { targetSha: head, status: "planned" as const, markdown: "# Issue Plan: Export" };
    receipts.result.mockResolvedValue(result);
    const claim = async () => undefined;
    await expect(dispatcher.dispatch(prepared, "owner", prompt, claim, signal)).resolves.toEqual(result);
    expect(receipts.stageInput).toHaveBeenCalledWith(issue.id, "owner", issue.id, {
      baseSha: head, targetBranch: "main", targetSha: head, prompt: "Stable review prompt",
      repositoryUrl: "https://git.example.test/sample/review-project.git", outputKind: "issue-plan", issueIid: 9,
    });
    gitlab.getBranchHeadSha.mockResolvedValue("c".repeat(40));
    await expect(dispatcher.dispatch(prepared, "owner", prompt, claim, signal)).resolves.toEqual(result);
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledTimes(1);
    gitlab.getIssue.mockResolvedValue({ iid: 9, state: "closed" });
    await expect(dispatcher.dispatch(prepared, "owner", prompt, claim, signal)).rejects.toThrow("no longer matches");
  });
});


it("freezes the selected native skill trees with the prompt and reuses them on reclaim", async () => {
  const { dispatcher, receipts, prompt } = fixture({ skillStore: true });
  const files = [{ path: "review/SKILL.md", content: "YWJj", executable: false }];
  const skillPackages = [{ name: "review-kit", sha: head, files }];
  const readSkills = vi.fn(async () => skillPackages);
  const dispatch = () => dispatcher.dispatch(task, "owner", prompt, async () => undefined,
    new AbortController().signal, undefined, readSkills);
  await dispatch();
  await dispatch();
  expect(receipts.stageInput).toHaveBeenCalledWith(task.id, "owner", task.id, expect.objectContaining({ skillPackages }));
  expect(readSkills).toHaveBeenCalledTimes(1);
  expect(prompt).toHaveBeenCalledTimes(1);
});

describe("native direct implementation", () => {
  it.each(["allowed", "disabled", "label removed"])("checks direct Issue visual permission again before launch (%s)", async change => {
    const store = new InMemoryStore();
    await store.updateProjectSettings(project.id, { reviewVisualVerification: true,
      reviewVisualRules: { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: ["ui"] } });
    const direct: Task = { ...task, trigger: "ISSUE_PLANNED_IMPLEMENTATION", mergeRequest: undefined, issue: { iid: 9 },
      triggerActor: { gitlabUserId: 77, username: "driver" },
      payload: { substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels",
        substrateIssueBranch: "main", issueAutomation: { labels: ["copilot/planned"], intent: "implementation" } } };
    const usesPlaywright = () => true;
    const { dispatcher, receipts, gitlab, prompt, start } = fixture({ allowApprovedIssueImplementation: true,
      modelProvider: "codex-native-oauth", usesPlaywright });
    const issue = { iid: 9, project_id: project.id, state: "opened", confidential: false, labels: ["ui"] };
    gitlab.getIssue.mockResolvedValue(issue);
    receipts.result.mockResolvedValue(undefined);
    const launched = vi.fn();
    start.mockImplementation(async (_plan, _signal, checkOwner) => {
      await checkOwner();
      if (change === "disabled") await store.updateProjectSettings(project.id, { reviewVisualVerification: false });
      if (change === "label removed") issue.labels = [];
      await checkOwner();
      launched();
      receipts.gitCandidate.mockResolvedValue({ targetSha: head, baseSha: head, candidateSha: "c".repeat(40),
        candidateTree: "d".repeat(40), bundleSha256: "e".repeat(64), bytes: Uint8Array.from([1, 2]) });
      return { progress: { state: "running" } };
    });
    const signal = new AbortController().signal;
    const result = dispatcher.dispatch(direct, "owner", prompt, async phase => {
      if (phase === "review-browser-start") await assertReviewBrowserAllowed(direct, store, gitlab, usesPlaywright, signal);
    }, signal);
    if (change === "allowed") {
      await expect(result).resolves.toMatchObject({ status: "git-candidate" });
      expect(launched).toHaveBeenCalledOnce();
    } else {
      await expect(result).rejects.toThrow("无法确认当前浏览器验证权限");
      expect(launched).not.toHaveBeenCalled();
    }
    expect(receipts.stageInput.mock.calls[0][3].browserArtifactsVersion).toBe(1);
  });

  it.each(["SLASH_FIX", "SLASH_BATCH", "ISSUE_PLANNED_IMPLEMENTATION"] as const)("pins %s to the driver without a plan approval", async trigger => {
    const { dispatcher, receipts, gitlab, prompt, start } = fixture({ allowApprovedMrImplementation: true,
      allowApprovedIssueImplementation: true, modelProvider: "codex-native-oauth" });
    const issue = trigger === "ISSUE_PLANNED_IMPLEMENTATION";
    const actor = { gitlabUserId: 77, username: "driver" };
    const direct = { ...task, trigger, generation: 1, triggerActor: actor,
      ...(issue ? { mergeRequest: undefined, issue: { iid: 9 },
        payload: { substrateIssueBranch: "main", issueAutomation: { labels: ["copilot/planned"], intent: "implementation" } } }
        : { mergeRequest: { ...task.mergeRequest!, sourceBranch: "topic" }, approvalActor: actor,
          command: { kind: trigger === "SLASH_FIX" ? "fix" : "batch", noPlan: true },
          payload: { providerRequest: { agent: "codex" }, noPlan: { headSha: head, generation: 1, noteId: "42" } } }),
    } as Task;
    const live = { ...liveMr, source_branch: "topic", target_project_id: project.id };
    gitlab.getMergeRequest.mockResolvedValue(live);
    const dispatch = () => dispatcher.dispatch(direct, "owner", prompt, async () => undefined, new AbortController().signal);
    if (!issue) {
      const moved = "c".repeat(40);
      gitlab.getMergeRequest.mockResolvedValueOnce({ ...live, sha: moved, diff_refs: { ...live.diff_refs, head_sha: moved } });
      await expect(dispatch()).rejects.toThrow("no longer matches the pinned Substrate review");
      expect(receipts.stageInput).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    }
    const candidate = { targetSha: head, baseSha: head, candidateSha: "c".repeat(40), candidateTree: "d".repeat(40),
      bundleSha256: "e".repeat(64), bytes: Uint8Array.from([1, 2]) };
    if (trigger === "SLASH_FIX") {
      receipts.gitCandidate.mockResolvedValueOnce(undefined);
      receipts.result.mockResolvedValue(undefined);
      start.mockResolvedValue({ progress: { state: "running" } });
    }
    receipts.gitCandidate.mockResolvedValueOnce(undefined).mockResolvedValue(candidate);
    await expect(dispatch()).resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    if (trigger === "SLASH_FIX") {
      await expect(dispatch()).resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
      expect(start).toHaveBeenCalledOnce();
      expect(receipts.stageInput).toHaveBeenCalledOnce();
    }
    const staged = receipts.stageInput.mock.calls[0][3];
    expect(staged).toMatchObject({ directActorId: 77, baseSha: head, targetSha: head,
      ...(issue ? { outputKind: "direct-issue-implementation", issueIid: 9 }
        : { outputKind: "direct-mr-implementation", directNoteId: "42", sourceBranch: "topic" }) });
    expect(staged.approvedPlan).toBeUndefined();
  });
});

describe("native rebase dispatch", () => {
  const pinned = { ...task, trigger: "CI_REBASE", mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" },
    payload: { providerRequest: { agent: "codex" }, ciRebase: { targetProjectId: project.id, targetHeadSha: base } } } as Task;
  const gitIdentity = { name: "Fixture", email: "fixture@example.test" };
  const candidate = { targetSha: head, baseSha: base, candidateSha: "c".repeat(40),
    candidateTree: "d".repeat(40), bundleSha256: "e".repeat(64), bytes: new Uint8Array([1, 2]) };

  const commits: Task = { ...pinned, trigger: "CI_COMMITS", command: { kind: "ci-commits" },
    payload: { ciCommits: { targetProjectId: project.id, targetHeadSha: base } } };
  const lagging = { ...liveMr, diff_refs: { ...liveMr.diff_refs, head_sha: "f".repeat(40) } };

  it("keeps the existing /ci-rebase diff requirement", async () => {
    const { dispatcher, receipts, gitlab, prompt } = fixture({ allowRebase: true, modelProvider: "codex-native-oauth" });
    gitlab.getMergeRequest.mockResolvedValue(lagging);
    gitlab.getBranchHeadSha.mockResolvedValue(base);
    await expect(dispatcher.dispatch(pinned, "owner", prompt, async () => undefined,
      new AbortController().signal, undefined, undefined, gitIdentity)).rejects.toThrow("changed the original rebase source or target");
    expect(receipts.stageInput).not.toHaveBeenCalled();
    expect(gitlab.getBranchHeadSha).toHaveBeenCalledOnce();
  });

  it("accepts a fresh /ci-commits while the diff lags only when both branch heads still match", async () => {
    const { dispatcher, receipts, gitlab, prompt } = fixture({ allowRebase: true, modelProvider: "codex-native-oauth" });
    gitlab.getMergeRequest.mockResolvedValue(lagging);
    gitlab.getBranchHeadSha.mockImplementation(async (_id, branch) => branch === "main" ? base : head);
    receipts.gitCandidate.mockResolvedValueOnce(undefined).mockResolvedValue(candidate);
    await expect(dispatcher.dispatch(commits, "owner", prompt, async () => undefined,
      new AbortController().signal, undefined, undefined, gitIdentity))
      .resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    expect(receipts.stageInput).toHaveBeenCalledWith(commits.id, "owner", commits.id, expect.objectContaining({
      outputKind: "commits", targetSha: head, baseSha: base, sourceBranch: "topic", targetBranch: "main",
    }));
    expect(gitlab.getBranchHeadSha.mock.calls.map(([id, branch]) => [id, branch])).toEqual([
      [project.id, "main"], [project.id, "topic"], [project.id, "main"], [project.id, "topic"],
    ]);
  });

  it.each([
    { reason: "MR revision", mr: { ...liveMr, sha: candidate.candidateSha } },
    { reason: "source project", mr: { ...lagging, source_project_id: 77 } },
    { reason: "target project", mr: { ...lagging, target_project_id: 77 } },
    { reason: "source branch", mr: { ...lagging, source_branch: "other" } },
    { reason: "target branch", mr: { ...lagging, target_branch: "other" } },
    { reason: "source head", mr: lagging, moved: "topic" },
    { reason: "target head", mr: lagging, moved: "main" },
  ])("rejects a changed $reason after staging /ci-commits", async ({ mr, moved }) => {
    const { dispatcher, receipts, gitlab, prompt, start } = fixture({ allowRebase: true, modelProvider: "codex-native-oauth" });
    gitlab.getMergeRequest.mockResolvedValueOnce(lagging).mockResolvedValue(mr);
    gitlab.getBranchHeadSha.mockImplementation(async (_id, branch) =>
      receipts.stageInput.mock.calls.length && branch === moved ? candidate.candidateSha : branch === "main" ? base : head);
    await expect(dispatcher.dispatch(commits, "owner", prompt, async () => undefined,
      new AbortController().signal, undefined, undefined, gitIdentity)).rejects.toThrow("changed the original rebase source or target");
    expect(receipts.stageInput).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it("admits a retry's historical text context while keeping native sessions excluded", async () => {
    const { dispatcher, receipts, gitlab, prompt } = fixture({ allowRebase: true, modelProvider: "codex-native-oauth" });
    const reuse = { inheritContext: true, target: "mr_fix_plan", previous: {
      source: "task", taskId: "previous", taskTrigger: "CI_REBASE", taskStatus: "FAILED", headSha: "f".repeat(40),
    } };
    const payload = { ciRebase: { targetProjectId: project.id, targetHeadSha: base }, runnerContextReuse: reuse };
    const retry = { ...pinned, payload } as Task;
    expect(dispatcher.supports(retry)).toBe(true);
    expect(dispatcher.supports({ ...retry, payload: { ...payload, runnerContextReuse: {
      ...reuse, previous: { ...reuse.previous, sessionId: "old-session" },
    } } })).toBe(false);
    gitlab.getBranchHeadSha.mockResolvedValue(base);
    receipts.gitCandidate.mockResolvedValueOnce(undefined).mockResolvedValue(candidate);
    await expect(dispatcher.dispatch(retry, "owner", prompt, async () => undefined,
      new AbortController().signal, undefined, undefined, gitIdentity))
      .resolves.toMatchObject({ status: "git-candidate", targetSha: head });
    expect(receipts.stageInput).toHaveBeenCalledWith(retry.id, "owner", retry.id,
      expect.objectContaining({ outputKind: "rebase", targetSha: head, baseSha: base }));
  });

  it("holds both frozen heads and delivers the signed candidate, including after the source has moved to it", async () => {
    const { dispatcher, receipts, gitlab, prompt, start } =
      fixture({ allowRebase: true, modelProvider: "codex-native-oauth" });
    expect(fixture().dispatcher.requiresRebase(pinned)).toBe(false);
    expect(dispatcher.requiresRebase(pinned)).toBe(true);
    expect(dispatcher.requiresRebase({ ...pinned, project: { ...project, id: 99 } })).toBe(false);
    expect(fixture().dispatcher.supports(pinned)).toBe(false);
    expect(dispatcher.supports(pinned)).toBe(true);
    expect(dispatcher.supports({ ...pinned, mergeRequest: { ...pinned.mergeRequest!,
      sourceProject: { id: 11, pathWithNamespace: "sample/foreign" },
    } })).toBe(false);
    gitlab.getBranchHeadSha.mockResolvedValue(base);
    receipts.gitCandidate.mockResolvedValueOnce(undefined).mockResolvedValue(candidate);
    const signal = new AbortController().signal;
    const claim = async () => undefined;
    const dispatch = () => dispatcher.dispatch(pinned, "owner", prompt, claim, signal, undefined, undefined, gitIdentity);
    await expect(dispatch()).resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    expect(receipts.stageInput).toHaveBeenCalledWith(pinned.id, "owner", pinned.id, expect.objectContaining({
      outputKind: "rebase", targetSha: head, baseSha: base, sourceBranch: "topic", targetBranch: "main", gitIdentity,
    }));
    gitlab.getMergeRequest.mockResolvedValue({ ...liveMr, sha: candidate.candidateSha,
      diff_refs: { ...liveMr.diff_refs, head_sha: candidate.candidateSha } });
    await expect(dispatch()).resolves.toEqual({ status: "git-candidate", targetSha: head, candidate });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses to start on a target branch that advanced after the request", async () => {
    const { dispatcher, receipts, prompt, start } = fixture({ allowRebase: true, modelProvider: "codex-native-oauth" });
    await expect(dispatcher.dispatch(pinned, "owner", prompt, async () => undefined, new AbortController().signal, undefined, undefined, gitIdentity))
      .rejects.toThrow("changed the original rebase source or target");
    expect(receipts.stageInput).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});

describe("native manual review-view explanation", () => {
  it.each(["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE"] as const)("keeps an invalid %s on its explicitly configured route", trigger => {
    const broken = { ...task, trigger, headSha: undefined, containerId: "old-container" };
    const { dispatcher } = fixture({ allowViewGeneration: true, allowViewExplanation: true, modelProvider: "codex-native-oauth" });
    expect(dispatcher.requiresViewTask(broken)).toBe(true);
    expect(dispatcher.supports(broken)).toBe(false);
    expect(dispatcher.supportsViewGeneration(broken)).toBe(false);
    expect(dispatcher.requiresViewTask({ ...broken, project: { ...project, id: 123 } })).toBe(false);
    expect(dispatcher.requiresViewTask({ ...broken, project: { ...project, pathWithNamespace: "another/project" } })).toBe(false);
    expect(fixture({ modelProvider: "codex-native-oauth" }).dispatcher.requiresViewTask(broken)).toBe(false);
  });

  it("stages compare.json on the newer saved view SHA regardless of the newer current GitLab branch HEAD", async () => {
    const historical = { ...task, trigger: "MR_REVIEW_VIEW_COMPARE" as const, headSha: base,
      payload: { reviewViewCompare: { comparisonId: "comparison", fromViewId: "older", toViewId: "newer" } } };
    const { dispatcher, receipts, gitlab, prompt } = fixture({
      allowViewExplanation: true, modelProvider: "codex-native-oauth",
    });
    const captured = captureNativeViewExplanation(base);
    const file = { from: { viewId: "older" }, to: { viewId: "newer", headSha: base } };
    const entry = { [REVIEW_VIEW_COMPARE_INPUT_FILE]: JSON.stringify(file) };
    await expect(captured.inputs.writeFiles("/tmp", entry)).rejects.toThrow("compare.json");
    await expect(captured.inputs.writeFiles(REVIEW_VIEW_COMPARE_INPUT_DIR, { [REVIEW_VIEW_COMPARE_INPUT_FILE]:
      JSON.stringify({ ...file, to: { ...file.to, headSha: head } }) })).rejects.toThrow("pinned views");
    await captured.inputs.writeFiles(REVIEW_VIEW_COMPARE_INPUT_DIR, entry);
    expect(fixture().dispatcher.supports(historical)).toBe(false);
    const result = { status: "explained" as const, targetSha: base,
      explanation: JSON.stringify({ explanation: { summary: "One new change.", items: [] } }) };
    receipts.result.mockResolvedValue(result);
    await expect(dispatcher.dispatch(historical, "owner", prompt, async () => undefined,
      new AbortController().signal, undefined, undefined, undefined, captured.read())).resolves.toEqual(result);
    expect(receipts.stageInput).toHaveBeenCalledWith(task.id, "owner", task.id, expect.objectContaining({
      outputKind: "view-explanation", targetSha: base, baseSha: base,
      viewExplanation: { fromId: "older", toId: "newer", text: JSON.stringify(file) },
    }));
    expect(gitlab.getMergeRequest).not.toHaveBeenCalled();
  });
});

it.each(["MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "MR_UPDATED_REVIEW"] as const)(
  "pins only the environment revision on first %s dispatch", async trigger => {
    const revision = "eeeeeeee-eeee-4eee-beee-eeeeeeeeeeee";
    const lookup = vi.fn(async () => revision);
    const { dispatcher, receipts } = fixture({ projectEnvironmentRevision: lookup, allowUpdatedReview: true,
      modelProvider: "codex-native-oauth", usesPlaywright: () => true });
    const run = () => dispatcher.dispatch({ ...task, trigger, mergeRequest: { ...task.mergeRequest!, sourceBranch: "topic" } },
      "owner", async () => "Inspect $QA_TOKEN", async () => undefined, new AbortController().signal);
    await run();
    await run();
    expect(lookup.mock.calls).toHaveLength(1);
    expect(lookup).toHaveBeenCalledWith(project.id);
    expect(receipts.stageInput).toHaveBeenCalledTimes(1);
    expect(receipts.stageInput.mock.calls[0]![3]).toMatchObject({
      prompt: "Inspect $QA_TOKEN", browserArtifactsVersion: 1, projectEnvironmentRevision: revision,
    });
  });

it("keeps empty and non-Codex environments out of the staged input", async () => {
  const lookup = vi.fn(async () => undefined);
  for (const agent of ["codex", "claude"] as const) {
    const { dispatcher, receipts, prompt } = fixture({ projectEnvironmentRevision: lookup, claudeEnabled: true });
    await dispatcher.dispatch({ ...task, agent }, "owner", prompt, async () => undefined, new AbortController().signal);
    expect(receipts.stageInput.mock.calls[0]![3]).not.toHaveProperty("projectEnvironmentRevision");
  }
  expect(lookup).toHaveBeenCalledTimes(1);
});
