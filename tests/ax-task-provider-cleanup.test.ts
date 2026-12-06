import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanupTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { axMergeRequestWriterKey } from "../apps/server/src/runtime/ax/workspace/ax-workspace-writer.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

/**
 * phase2 2.8 N3.5 (debt-list D-64): terminal cleanup of a provider (Copilot / custom gateway) AX execution. It holds
 * no native reservation, so a cancelled or superseded one is only stopped, its logs redacted and its MR writer, if
 * any, released; a native task's cleanup is unchanged. The real database side is in ax-credential-reservation.integration.test.ts.
 */
const h = vi.hoisted(() => ({
  claim: vi.fn(), renew: vi.fn(), unstarted: vi.fn(), releaseNative: vi.fn(), writeNative: vi.fn(),
  releaseWriter: vi.fn(), run: vi.fn(), tokens: vi.fn(), refresh: vi.fn(), readRefresh: vi.fn(), injection: vi.fn(),
}));
// Each path is the file ax-task-agent.ts imports by the matching "./…" specifier.
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  claimAxTerminalCleanup: h.claim, renewAxTerminalCleanup: h.renew, releaseAxUnstartedCredentialReservation: h.unstarted,
  releaseAxCredentialReservation: h.releaseNative, writeAxReservedCredential: h.writeNative }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-workspace-writer.ts", async (original) => ({ ...await original<object>(), releaseAxWorkspaceWriter: h.releaseWriter }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: h.run }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts", async (original) => ({ ...await original<object>(),
  readAxExecutionCredentialTokens: h.tokens, persistAxCredentialRefresh: h.refresh, readAxCredentialRefresh: h.readRefresh }));
vi.mock("../apps/server/src/credential-injection.ts", async (original) => ({ ...await original<object>(), resolveCredentialInjection: h.injection }));

const EXECUTION = { task: { name: "sandbox", atespace: "space" }, executionId: "agent-1", requestHash: "a".repeat(64),
  requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
const COPILOT = { actual: "copilot", credentialId: "cred-copilot" };
const NATIVE = { actual: "default", nativeMethod: "oauth", credentialId: "cred-native" };

function terminal(status: "CANCELLED" | "SUPERSEDED" | "FAILED" | "RUNNING", options: { providerResolved: Record<string, unknown>; phase: string; mr?: boolean }) {
  return {
    id: "task-1", status, runOwner: "ax-cleanup-owner", agent: "codex", project: { id: 7, pathWithNamespace: "fe/app" },
    ...(options.mr === false ? { issue: { iid: 9 } } : { mergeRequest: { iid: 3 } }),
    payload: { providerResolved: options.providerResolved },
    runnerExecution: { backend: "ax", revision: 3, phase: options.phase, processId: "process-1", execution: EXECUTION, offsets: { stdout: 0, stderr: 0 } },
  };
}

function writerRow() {
  return { key: axMergeRequestWriterKey(7, 3), token: "writer-token", taskId: "task-1", attemptId: EXECUTION.executionId, executionJson: EXECUTION };
}

function setup(task: ReturnType<typeof terminal>, rows: unknown[]) {
  h.claim.mockResolvedValue(task);
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const redactStoredTaskText = vi.fn(async () => ({ logScanTruncated: false }));
  const tokenStore = new InMemoryStore();
  const revokeProxyTaskTokens = vi.fn(tokenStore.revokeProxyTaskTokens.bind(tokenStore));
  const addLog = vi.fn(async () => undefined);
  const input = {
    store: { getTask: vi.fn(async () => task), redactStoredTaskText, revokeProxyTaskTokens, addLog } as never,
    db: { axCredentialReservation: { findMany: vi.fn(async () => rows) }, task: { updateMany } } as never,
    config: {} as AppConfig, guest: {} as never, taskId: "task-1", timeoutMs: 1000,
    redactor: createTaskRedactor({ secrets: ["synthetic-per-task-proxy-token"] }),
  };
  return { input, updateMany, redactStoredTaskText, tokenStore, revokeProxyTaskTokens, addLog };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.run.mockResolvedValue(130);
});

describe("terminal cleanup of a provider execution", () => {
  it.each(["CANCELLED", "SUPERSEDED"] as const)("stops it, redacts its logs and releases the MR writer when %s", async (status) => {
    const { input, redactStoredTaskText } = setup(terminal(status, { providerResolved: COPILOT, phase: "running" }), [writerRow()]);

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.run).toHaveBeenCalledWith(expect.objectContaining({ cleanupStatus: status, runOwner: "ax-cleanup-owner" }));
    expect(redactStoredTaskText).toHaveBeenCalledOnce();
    // The proxy token by its shape (2.8 N4): the cleaning run may not have issued it.
    const shaped = `ci-agent-task-${"Ab_-".repeat(10)}xyz`;
    const sweep = (redactStoredTaskText.mock.calls[0] as unknown as [string, { text: { redact(text: string): string } }])[1];
    expect(sweep.text.redact(`OPENAI_API_KEY=${shaped}`)).toBe("OPENAI_API_KEY=[REDACTED]");
    expect(h.run).toHaveBeenCalledWith(expect.objectContaining({ redactor: expect.objectContaining({ rewrites: true }) }));
    expect(h.releaseWriter).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ key: axMergeRequestWriterKey(7, 3), mrWriter: true, cleanupStatus: status }));
    // No native credential work at all.
    expect(h.tokens).not.toHaveBeenCalled();
    expect(h.injection).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.writeNative).not.toHaveBeenCalled();
    expect(h.releaseNative).not.toHaveBeenCalled();
  });

  it("releases the writer of an already exited provider execution without stopping anything new", async () => {
    const { input } = setup(terminal("CANCELLED", { providerResolved: COPILOT, phase: "exited" }), [writerRow()]);
    h.run.mockResolvedValueOnce(0);
    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");
    expect(h.tokens).not.toHaveBeenCalled();
    expect(h.releaseWriter).toHaveBeenCalledOnce();
  });

  it("stops a provider execution that holds no row at all (an Issue task without a writer)", async () => {
    const { input, redactStoredTaskText } = setup(terminal("CANCELLED", { providerResolved: COPILOT, phase: "running", mr: false }), []);

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.run).toHaveBeenCalledWith(expect.objectContaining({ cleanupStatus: "CANCELLED" }));
    expect(redactStoredTaskText).toHaveBeenCalledOnce();
    expect(h.releaseWriter).not.toHaveBeenCalled();
  });

  it.each(["prepared", "exited"])("has nothing to stop for a provider execution without rows in phase %s", async (phase) => {
    const { input } = setup(terminal("CANCELLED", { providerResolved: COPILOT, phase, mr: false }), []);
    expect(await cleanupTaskAxNativeAgent(input)).toBe("no-reservation");
    expect(h.run).not.toHaveBeenCalled();
  });

  it("refuses a native binding beside a provider execution, keeping every row", async () => {
    const nativeRow = { key: "b".repeat(64), token: "native-token", taskId: "task-1", attemptId: EXECUTION.executionId, executionJson: EXECUTION };
    const { input } = setup(terminal("CANCELLED", { providerResolved: COPILOT, phase: "running" }), [writerRow(), nativeRow]);
    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("AX terminal cleanup found a native credential binding for a provider execution");
    expect(h.run).not.toHaveBeenCalled();
    expect(h.releaseWriter).not.toHaveBeenCalled();
  });

  it.each(["CANCELLED", "SUPERSEDED", "FAILED"] as const)("revokes the %s task token on repeated sweeps while preserving an unconfirmed writer", async status => {
    const { input, tokenStore, revokeProxyTaskTokens } = setup(terminal(status, { providerResolved: COPILOT, phase: "unconfirmed" }), [writerRow()]);
    const tokens = createProxyTaskTokenService(tokenStore);
    const issued = await tokens.issue({ taskId: input.taskId, credentialId: COPILOT.credentialId });
    h.run.mockRejectedValueOnce(new Error("AX stopped execution has no durable exit receipt; cleanup remains unconfirmed"));
    h.run.mockRejectedValueOnce(new Error("AX stopped execution has no durable exit receipt; cleanup remains unconfirmed"));
    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("no durable exit receipt");
    await expect(tokens.resolve(issued.token)).resolves.toBeUndefined();
    const revokedAt = (await tokenStore.getProxyTaskToken(issued.tokenHash))?.revokedAt;
    expect(revokedAt).toBeDefined();
    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("no durable exit receipt");
    expect((await tokenStore.getProxyTaskToken(issued.tokenHash))?.revokedAt).toBe(revokedAt);
    expect(revokeProxyTaskTokens.mock.calls).toEqual([[{ taskId: input.taskId }], [{ taskId: input.taskId }]]);
    expect(h.releaseWriter).not.toHaveBeenCalled();
  });

  it("still attempts to stop a provider execution without a reservation when token revocation fails", async () => {
    const { input, revokeProxyTaskTokens, addLog } = setup(terminal("FAILED", { providerResolved: COPILOT, phase: "running", mr: false }), []);
    revokeProxyTaskTokens.mockRejectedValueOnce(new Error("synthetic credential store failure"));
    await expect(cleanupTaskAxNativeAgent(input)).resolves.toBe("released");
    expect(h.run).toHaveBeenCalledOnce();
    expect(addLog).toHaveBeenCalledWith(input.taskId, "system", "Failed to revoke terminal AX task proxy tokens");
    expect(h.releaseWriter).not.toHaveBeenCalled();
  });

  it("leaves a RUNNING task token usable", async () => {
    const { input, tokenStore, revokeProxyTaskTokens } = setup(terminal("RUNNING", { providerResolved: COPILOT, phase: "running" }), [writerRow()]);
    const tokens = createProxyTaskTokenService(tokenStore);
    const issued = await tokens.issue({ taskId: input.taskId, credentialId: COPILOT.credentialId });
    expect(await cleanupTaskAxNativeAgent(input)).toBe("not-claimed");
    expect(revokeProxyTaskTokens).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.releaseWriter).not.toHaveBeenCalled();
    await expect(tokens.resolve(issued.token)).resolves.toMatchObject({ taskId: input.taskId });
  });

  it("keeps the writer and gives up its cleanup claim when stopping fails, so a later cleanup can claim it again", async () => {
    const { input, updateMany } = setup(terminal("CANCELLED", { providerResolved: COPILOT, phase: "running" }), [writerRow()]);
    h.run.mockRejectedValueOnce(new Error("synthetic stop failure"));

    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("synthetic stop failure");

    expect(h.releaseWriter).not.toHaveBeenCalled();
    // The finally block clears the cleanup claim (runOwner / runClaimUntil) for the next claimAxTerminalCleanup.
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "task-1", status: "CANCELLED", runOwner: "ax-cleanup-owner" },
      data: { runOwner: null, runClaimUntil: null } });
  });
});

describe("terminal cleanup of a native task without rows (unchanged)", () => {
  it.each(["running", "exited"])("still has nothing to do in phase %s: no stop call", async (phase) => {
    const { input, redactStoredTaskText } = setup(terminal("CANCELLED", { providerResolved: NATIVE, phase }), []);
    expect(await cleanupTaskAxNativeAgent(input)).toBe("no-reservation");
    expect(h.run).not.toHaveBeenCalled();
    expect(redactStoredTaskText).not.toHaveBeenCalled();
  });

  it("still refuses a route that is neither native nor a credential-bound provider", async () => {
    const { input } = setup(terminal("CANCELLED", { providerResolved: { actual: "copilot" }, phase: "running" }), [writerRow()]);
    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("AX terminal cleanup differs from the native provider");
    expect(h.releaseWriter).not.toHaveBeenCalled();
  });
});
