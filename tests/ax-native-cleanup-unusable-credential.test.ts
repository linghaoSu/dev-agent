import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanupTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AxCredentialWritebackRefusedError, axNativeCredentialKey } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

/**
 * D-72 MR-6 (decision Q4 in docs/design/ax-reclaim-d72.md): the terminal cleanup of a native AX execution whose credential
 * can no longer take the sandbox's refreshed token back (its row deleted, disabled, moved, or its files changed by another
 * writer) still stops the execution, then discards the refreshed token (a write that writes nothing, only settling the
 * reservation) and releases it, with a task log line saying which case it was. Any other failure keeps the reservation as
 * before. The database side (clearing a refused write's mark) is in ax-credential-reservation.integration.test.ts.
 *
 * Mocked: the reservation writes and release, the execution stop, the Guest token read, the OAuth writeback and the
 * credential lookup. The cleanup's own decisions run for real.
 */
const h = vi.hoisted(() => ({
  claim: vi.fn(), renew: vi.fn(), releaseNative: vi.fn(), writeNative: vi.fn(),
  run: vi.fn(), tokens: vi.fn(), refresh: vi.fn(), injection: vi.fn(),
}));
// Each path is the file ax-task-agent.ts imports by the matching "./…" specifier.
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  claimAxTerminalCleanup: h.claim, renewAxTerminalCleanup: h.renew,
  releaseAxCredentialReservation: h.releaseNative, writeAxReservedCredential: h.writeNative }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: h.run }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts", async (original) => ({ ...await original<object>(),
  readAxExecutionCredentialTokens: h.tokens, persistAxCredentialRefresh: h.refresh }));
vi.mock("../apps/server/src/credential-injection.ts", async (original) => ({ ...await original<object>(), resolveCredentialInjection: h.injection }));

const EXECUTION = { task: { name: "sandbox", atespace: "space" }, executionId: "agent-1", requestHash: "a".repeat(64),
  requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
const INJECTION = { credentialId: "cred-native", agent: "codex", method: "oauth", hostDir: "/host/credentials/cred-native",
  serverDir: "/data/credentials/cred-native" };
// The exact lines axCredentialDiscardedLog writes (ax-task-agent.ts).
const LOG = {
  changed: "AX 终态清理：凭证文件在任务运行期间被其他写入方更新过（重新登录，或共用这条凭证的 Docker 任务刷新），沙箱里刷新出的令牌已丢弃，没有回写；"
    + "远端执行已停止，占用已释放。如果之后这条凭证登录失效，需要重新登录。",
  // A deleted credential cannot be restored, so there is no "after it is restored" advice.
  deleted: "AX 终态清理：这个任务使用的原生凭证已被删除，沙箱里刷新出的令牌已丢弃，没有回写；远端执行已停止，占用已释放。",
  disabled: "AX 终态清理：这个任务使用的原生凭证已被停用，沙箱里刷新出的令牌已丢弃，没有回写；远端执行已停止，占用已释放。凭证恢复后可能需要重新登录。",
  moved: "AX 终态清理：这个任务使用的原生凭证改了存放位置，沙箱里刷新出的令牌已丢弃，没有回写；远端执行已停止，占用已释放。凭证恢复后可能需要重新登录。",
};

function setup(nativeMethod: "oauth" | "apiKey" = "oauth") {
  // An Issue task (its writer is the Task's own workspace, not held here): one native reservation bound to its execution.
  const task = {
    id: "task-1", status: "CANCELLED", runOwner: "ax-cleanup-owner", agent: "codex", project: { id: 7, pathWithNamespace: "fe/app" },
    issue: { iid: 9 }, payload: { providerResolved: { actual: "default", nativeMethod, credentialId: "cred-native" } },
    runnerExecution: { backend: "ax", revision: 3, phase: "running", processId: "process-1", execution: EXECUTION, offsets: { stdout: 0, stderr: 0 } },
  };
  const row = { key: axNativeCredentialKey("codex", "cred-native"), token: "native-token", taskId: "task-1", attemptId: EXECUTION.executionId,
    executionJson: EXECUTION };
  h.claim.mockResolvedValue(task);
  const addLog = vi.fn(async () => undefined);
  const input = {
    store: { getTask: vi.fn(async () => task), redactStoredTaskText: vi.fn(async () => ({ logScanTruncated: false })), addLog } as never,
    db: { axCredentialReservation: { findMany: vi.fn(async () => [row]) }, task: { updateMany: vi.fn(async () => ({ count: 1 })) } } as never,
    config: {} as AppConfig, guest: {} as never, taskId: "task-1", timeoutMs: 1000,
    redactor: createTaskRedactor({ secrets: [] }),
  };
  return { input, addLog, reservationKey: row.key };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.run.mockResolvedValue(130);
  h.tokens.mockResolvedValue([]);
  h.injection.mockResolvedValue(INJECTION);
  h.writeNative.mockResolvedValue("written");
  h.releaseNative.mockResolvedValue(undefined);
});

describe("terminal cleanup when the native credential cannot take the refreshed token back (D-72 MR-6)", () => {
  it("still stops the execution and releases the reservation when the credential row was deleted, writing nothing back", async () => {
    const { input, addLog, reservationKey } = setup();
    h.injection.mockResolvedValue(undefined);

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.run).toHaveBeenCalledOnce();
    expect(h.refresh).not.toHaveBeenCalled();
    // The only "write" settles the reservation and writes nothing.
    expect(h.writeNative).toHaveBeenCalledOnce();
    await expect(h.writeNative.mock.calls[0]![2]()).resolves.toBeUndefined();
    expect(h.releaseNative).toHaveBeenCalledWith(input.db, expect.objectContaining({ key: reservationKey, taskId: "task-1" }));
    expect(addLog).toHaveBeenCalledWith("task-1", "system", LOG.deleted);
  });

  it.each(["changed", "disabled", "moved"] as const)("discards the refreshed token and releases when the writeback is refused (%s)", async (reason) => {
    const { input, addLog } = setup();
    h.refresh.mockRejectedValue(new AxCredentialWritebackRefusedError(reason, "synthetic refusal"));

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.run).toHaveBeenCalledOnce();
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(h.writeNative).toHaveBeenCalledOnce();
    expect(h.releaseNative).toHaveBeenCalledOnce();
    expect(addLog).toHaveBeenCalledWith("task-1", "system", LOG[reason]);
  });

  it("says nothing about a discarded token or a new login for an API key credential, which is never written back", async () => {
    const { input, addLog } = setup("apiKey");
    h.injection.mockResolvedValue(undefined);

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.writeNative).toHaveBeenCalledOnce();
    expect(h.releaseNative).toHaveBeenCalledOnce();
    expect(addLog).toHaveBeenCalledWith("task-1", "system", "AX 终态清理：这个任务使用的原生凭证已被删除，远端执行已停止，占用已释放。");
  });

  it("still releases when the log line cannot be written", async () => {
    const { input, addLog } = setup();
    h.refresh.mockRejectedValue(new AxCredentialWritebackRefusedError("disabled", "synthetic refusal"));
    addLog.mockRejectedValue(new Error("synthetic database refusal"));

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");
    expect(h.releaseNative).toHaveBeenCalledOnce();
  });
});

describe("terminal cleanup of a native execution otherwise (unchanged)", () => {
  it("writes the refreshed token back, then releases, without a discard or a log line", async () => {
    const { input, addLog } = setup();
    h.refresh.mockResolvedValue("written");

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.refresh).toHaveBeenCalledOnce();
    expect(h.writeNative).not.toHaveBeenCalled();
    expect(h.releaseNative).toHaveBeenCalledOnce();
    expect(addLog).not.toHaveBeenCalled();
  });

  it("keeps the reservation when the writeback fails for any other reason", async () => {
    const { input, addLog } = setup();
    h.refresh.mockRejectedValue(new Error("AX credential refresh differs from the task credential"));

    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("AX credential refresh differs from the task credential");

    expect(h.writeNative).not.toHaveBeenCalled();
    expect(h.releaseNative).not.toHaveBeenCalled();
    expect(addLog).not.toHaveBeenCalled();
  });

  it("settles an API key reservation without reading the credential and releases it, as before", async () => {
    const { input, addLog } = setup("apiKey");
    h.injection.mockResolvedValue({ ...INJECTION, method: "apikey" });

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.writeNative).toHaveBeenCalledOnce();
    expect(h.releaseNative).toHaveBeenCalledOnce();
    expect(addLog).not.toHaveBeenCalled();
  });
});
