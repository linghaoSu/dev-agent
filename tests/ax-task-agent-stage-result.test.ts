import { describe, expect, it, vi } from "vitest";
import { axRoundStage, ownAxNativeResult, runTaskAxNativeAgent, taskAxAgentExecutionId } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { AxDeterministicRefusalError } from "../apps/server/src/runtime/ax/task/refusal.ts";
import { reviewViewRoundAttempt } from "../apps/server/src/modules/review-view/rounds.ts";

/**
 * Phase 2 2.3-1: runTaskAxNativeAgent restores a completed native result only when it belongs to the execution being
 * started (ownAxNativeResult is the check before restoreAxNativeAgentResult on the path without a workspace writer).
 */
const taskId = "task-stage";
const initialId = taskAxAgentExecutionId(taskId, "initial");
const roundId = taskAxAgentExecutionId(taskId, "round-1");

function completed(executionId: string, exitCode = 0) {
  const execution = { task: { name: "task-1", atespace: "ci-agent" }, executionId, requestHash: "a".repeat(64),
    requestPath: `/workspace/input/${executionId}/request.json`, directory: `/workspace/${executionId}` };
  return { ...execution, agentResult: { execution, exitCode, providerResolved: { actual: "default" } } };
}

describe("ownAxNativeResult", () => {
  it("keeps the single run's behaviour: the initial stage finds its own latest result", () => {
    expect(ownAxNativeResult({ payload: { axNativeResult: completed(initialId, 3) } }, initialId)?.exitCode).toBe(3);
  });

  it("never hands a round the latest result of another stage", () => {
    expect(ownAxNativeResult({ payload: { axNativeResult: completed(initialId) } }, roundId)).toBeUndefined();
  });

  it("restores a non-latest stage from the results kept by execution id", () => {
    const payload = { axNativeResult: completed(roundId, 1), axNativeStageResults: { [roundId]: completed(roundId, 1) } };
    expect(ownAxNativeResult({ payload }, roundId)?.exitCode).toBe(1);
    const later = taskAxAgentExecutionId(taskId, "round-2");
    const both = { axNativeResult: completed(later, 2), axNativeStageResults: { [roundId]: completed(roundId, 1), [later]: completed(later, 2) } };
    expect(ownAxNativeResult({ payload: both }, roundId)?.exitCode).toBe(1);
    expect(ownAxNativeResult({ payload: both }, later)?.exitCode).toBe(2);
  });

  it("ignores a kept entry whose execution is not the key it is filed under", () => {
    const payload = { axNativeStageResults: { [roundId]: completed(initialId) } };
    expect(ownAxNativeResult({ payload }, roundId)).toBeUndefined();
  });

  it("finds nothing on a task without a completed result", () => {
    expect(ownAxNativeResult({ payload: {} }, initialId)).toBeUndefined();
    expect(ownAxNativeResult({ payload: undefined }, initialId)).toBeUndefined();
  });
});

/**
 * !618 review ①: a group round that retries cold after a failed fork is a new execution, and each try keeps its own
 * identity across a reclaim. The worker names an AX round stage with axRoundStage(attempt) (worker.ts runRound).
 */
describe("review view round attempts on AX", () => {
  const stageOf = (attempt: string) => taskAxAgentExecutionId(taskId, axRoundStage(attempt));
  const fork = reviewViewRoundAttempt({ kind: "group", index: 2, total: 3, session: "fork" });
  const cold = reviewViewRoundAttempt({ kind: "group", index: 2, total: 3, session: "cold" });

  it("gives the cold retry of a round another execution than its failed fork", () => {
    expect(fork).not.toBe(cold);
    expect(stageOf(fork)).not.toBe(stageOf(cold));
    // The failed fork's result is the latest one; the cold retry does not take it for its own.
    const payload = { axNativeResult: completed(stageOf(fork), 1), axNativeStageResults: { [stageOf(fork)]: completed(stageOf(fork), 1) } };
    expect(ownAxNativeResult({ payload }, stageOf(cold))).toBeUndefined();
  });

  it("names a try by the round itself, so a reclaimed run restores each try to its own result", () => {
    // Same round, same try: the same name on every call, whatever ran before it.
    expect(reviewViewRoundAttempt({ kind: "group", index: 2, total: 3, session: "fork" })).toBe(fork);
    expect(reviewViewRoundAttempt({ kind: "compare" })).toBe("compare");
    const compare = stageOf(reviewViewRoundAttempt({ kind: "compare" }));
    const payload = { axNativeResult: completed(compare, 0), axNativeStageResults: {
      [stageOf(fork)]: completed(stageOf(fork), 1), [stageOf(cold)]: completed(stageOf(cold), 0), [compare]: completed(compare, 0) } };
    expect(ownAxNativeResult({ payload }, stageOf(fork))?.exitCode).toBe(1);
    expect(ownAxNativeResult({ payload }, stageOf(cold))?.exitCode).toBe(0);
    expect(ownAxNativeResult({ payload }, compare)?.exitCode).toBe(0);
  });

  it("turns every attempt the rounds give into a valid stage name, and refuses an invalid one", () => {
    for (const attempt of [reviewViewRoundAttempt({ kind: "group", index: 999, total: 999, session: "cold" }), reviewViewRoundAttempt({ kind: "compare" }), "x".repeat(50)]) {
      expect(axRoundStage(attempt)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
    for (const attempt of ["", "x".repeat(51), "group 1", "group/1", "组-1"]) {
      expect(() => axRoundStage(attempt)).toThrow("Invalid agent round attempt");
    }
  });
});

/**
 * !618 review: after later rounds completed, the initial stage's result is replaced and not kept by id. A reclaimed
 * run fails closed instead of running the initial stage again (how it resumes is decided with 2.3-6).
 */
describe("runTaskAxNativeAgent: the initial stage after later rounds", () => {
  it("fails closed without a writer when later stage results exist and the initial one is gone", async () => {
    const workspacePath = `${AX_WORKSPACE_ROOT}/repositories/test-ax`;
    const later = taskAxAgentExecutionId(taskId, axRoundStage("compare"));
    const task = { id: taskId, status: "RUNNING", runOwner: "worker", runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
      trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, issue: { iid: 3 }, workspacePath,
      payload: { axNativeResult: completed(later), axNativeStageResults: { [later]: completed(later) } } };
    const run = runTaskAxNativeAgent({
      store: { getTask: async () => task } as never, db: { $queryRaw: async () => [{ now: new Date() }] } as never,
      config: {} as never, guest: {} as never, taskRef: { name: "task-1", atespace: "ci-agent" }, taskId, runOwner: "worker", stage: "initial",
      options: { taskId, agent: "codex", workspaceContainerPath: workspacePath, projectPath: "test/ax" } as never,
      timeoutMs: 1000, redactor: {} as never,
    });
    await expect(run).rejects.toThrow("cannot run its initial stage again");
    // D-72 MR-4 (R8s): a deterministic refusal, so the Worker fails the task instead of retaining it.
    await expect(run).rejects.toBeInstanceOf(AxDeterministicRefusalError);
    await expect(run).rejects.toThrow("这个任务的初始阶段结果已被后续轮次覆盖");
  });
});

/**
 * D-72 MR-4 (R7b): before any execution of this stage was launched, a credential that no longer matches the recorded
 * route, or a task with no usable credential, is refused deterministically. The read-only review view holds no writer, so
 * nothing was bound to an execution.
 */
describe("runTaskAxNativeAgent: credential refusals before launch", () => {
  const workspacePath = `${AX_WORKSPACE_ROOT}/repositories/test-ax`;
  function start(providerResolved: object, addLog: (taskId: string, stream: string, message: string) => Promise<unknown> = async () => undefined,
    credential?: { injection: object; row: object | null }) {
    const task = { id: taskId, status: "RUNNING", runOwner: "worker", runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
      trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, issue: { iid: 3 }, workspacePath,
      payload: { providerResolved } };
    return runTaskAxNativeAgent({
      store: { getTask: async () => task, addLog } as never,
      db: { $queryRaw: async () => [{ now: new Date() }], agentCredential: { findUnique: async () => credential?.row ?? null } } as never,
      config: {} as never, guest: {} as never, taskRef: { name: "task-1", atespace: "ci-agent" }, taskId, runOwner: "worker", stage: "initial",
      options: { taskId, agent: "codex", workspaceContainerPath: workspacePath, projectPath: "test/ax" } as never,
      ...(credential ? { injection: credential.injection as never } : {}),
      timeoutMs: 1000, redactor: {} as never,
    });
  }
  const NATIVE = { actual: "default", requested: "default", nativeMethod: "oauth", credentialId: "cred-1" };
  // assertInjectionUnderEnforce's no-credential branch (credential-injection.ts): `message` names the deployment
  // configuration and goes to the task log; only `userMessage(undefined)` reaches the explanation.
  const DEPLOYMENT_HINT = "凭证作用域已启用，但本次运行未解析到可用凭证";
  const USER_MESSAGE = "未找到可用凭证：请项目 Maintainer 绑定 对应 agent 凭证后重新触发";

  it("refuses a route recorded for another provider", async () => {
    const run = start({ actual: "copilot", requested: "copilot", credentialId: "cred-1" });
    await expect(run).rejects.toBeInstanceOf(AxDeterministicRefusalError);
    await expect(run).rejects.toThrow("这个任务记录的凭证与当前可用的原生凭证不一致");
    await expect(run).rejects.toThrow("AX native agent differs from the task credential");
  });

  it("refuses a native route without a usable credential, showing only the user-facing wording", async () => {
    const addLog = vi.fn(async (_taskId: string, _stream: string, _message: string) => undefined);
    const error = await start(NATIVE, addLog).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AxDeterministicRefusalError);
    expect((error as Error).message).toBe(USER_MESSAGE);
    expect((error as Error).message).not.toContain(DEPLOYMENT_HINT);
    expect(addLog).toHaveBeenCalledWith(taskId, "system", DEPLOYMENT_HINT);
  });

  // checkCredential, before launch: the matching credential row was deleted or disabled since the task was admitted.
  it.each([
    ["deleted", null],
    ["disabled", { id: "cred-1", agent: "codex", method: "oauth", disabledReason: "revoked", storageDir: "cred-1" }],
  ])("refuses a native credential %s before launch", async (_label, row) => {
    const injection = { credentialId: "cred-1", agent: "codex", method: "oauth", hostDir: "/host/credentials/cred-1", serverDir: "/data/credentials/cred-1" };
    const error = await start(NATIVE, undefined, { injection, row }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AxDeterministicRefusalError);
    expect((error as Error).message).toBe("这个任务使用的原生凭证已被解绑、停用、删除或改了存放位置，AX 无法继续。请绑定可用的凭证后重新触发。"
      + "（AX agent source is no longer an active native credential）");
  });

  it("still throws the refusal when the log write fails", async () => {
    const addLog = vi.fn(async (_taskId: string, _stream: string, _message: string): Promise<unknown> => { throw new Error("synthetic database refusal"); });
    const error = await start(NATIVE, addLog).catch((e: unknown) => e);
    expect(addLog).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(AxDeterministicRefusalError);
    expect((error as Error).message).toBe(USER_MESSAGE);
  });
});
