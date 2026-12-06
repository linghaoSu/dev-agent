import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanupTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

/**
 * the !650 / !652 sandbox leak, docs/development/ax-runtime.md: a native review superseded while its workspace preparation ran (execution id
 * `ws-…`, no reservation row: a preparation takes none). The terminal cleanup now stops that execution and writes it
 * exited (runAxExecution under the cleanup status), so idle suspend can take its sandbox; before, it returned
 * "no-reservation", the execution stayed running and the sandbox held an AX worker for good. Everything else without a
 * row is unchanged. Which tasks the sweep offers is tested on PostgreSQL (ax-credential-reservation.integration.test.ts).
 *
 * Mocked: the cleanup claim and the execution run (the remote stop and exit receipt). The cleanup's own decision runs
 * for real.
 */
const h = vi.hoisted(() => ({ claim: vi.fn(), renew: vi.fn(), run: vi.fn() }));
// Each path is the file ax-task-agent.ts imports by the matching "./…" specifier.
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  claimAxTerminalCleanup: h.claim, renewAxTerminalCleanup: h.renew }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: h.run }));

const WORKSPACE = "ws-0123456789abcdef01234567-" + "a".repeat(64);
const AGENT = "agent-" + "b".repeat(64);

function setup(executionId: string, phase: string, extra: Record<string, unknown> = {},
  providerResolved: Record<string, unknown> = { actual: "default", nativeMethod: "oauth", credentialId: "cred-native" }) {
  const task = {
    id: "task-1", status: "SUPERSEDED", runOwner: "ax-cleanup-owner", agent: "codex", project: { id: 7, pathWithNamespace: "fe/app" },
    mergeRequest: { iid: 650 }, payload: { providerResolved },
    runnerExecution: { backend: "ax", revision: 3, phase, offsets: { stdout: 0, stderr: 0 },
      ...(phase === "running" ? { processId: "process-1" } : {}), ...(phase === "exited" ? { processId: "process-1", exitCode: 0 } : {}),
      execution: { task: { name: "sandbox", atespace: "space" }, executionId, requestHash: "c".repeat(64),
        requestPath: "/workspace/input/request.json", directory: "/workspace/execution" }, ...extra },
  };
  h.claim.mockResolvedValue(task);
  const redactStoredTaskText = vi.fn(async () => ({ logScanTruncated: false }));
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const input = {
    store: { getTask: vi.fn(async () => task), redactStoredTaskText, revokeProxyTaskTokens: vi.fn(async () => 0) } as never,
    db: { axCredentialReservation: { findMany: vi.fn(async () => []) }, task: { updateMany } } as never,
    config: {} as AppConfig, guest: {} as never, taskId: "task-1", timeoutMs: 1000, redactor: createTaskRedactor({ secrets: [] }),
  };
  return { input, redactStoredTaskText, updateMany };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.run.mockResolvedValue(143);
});

describe("terminal cleanup of a workspace stage the task was ended during (the !650 / !652 sandbox leak, docs/development/ax-runtime.md)", () => {
  it("stops the running stage and writes it exited under the cleanup status, then gives up its claim", async () => {
    const { input, redactStoredTaskText, updateMany } = setup(WORKSPACE, "running");

    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

    expect(h.run).toHaveBeenCalledOnce();
    // A process the Guest no longer knows (gRPC NOT_FOUND) may be recorded stopped for this stage only (runtime/ax/execution/checkpoint.ts).
    expect(h.run).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-1", runOwner: "ax-cleanup-owner", cleanupStatus: "SUPERSEDED",
      cleanupMissingProcess: true }));
    expect(redactStoredTaskText).toHaveBeenCalledOnce();
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "task-1", status: "SUPERSEDED", runOwner: "ax-cleanup-owner" },
      data: { runOwner: null, runClaimUntil: null } });
  });

  it.each(["starting", "unconfirmed"])("also settles a stage left %s", async (phase) => {
    const { input } = setup(WORKSPACE, phase);
    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");
    expect(h.run).toHaveBeenCalledOnce();
  });

  it("does not let a provider execution without rows be recorded stopped without its receipt", async () => {
    const { input } = setup(AGENT, "running", {}, { actual: "copilot", credentialId: "cred-copilot" });
    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");
    expect(h.run).toHaveBeenCalledOnce();
    expect(h.run.mock.calls[0]![0]).not.toHaveProperty("cleanupMissingProcess");
  });

  it("leaves an unconfirmed stop to the next sweep: the error propagates", async () => {
    const { input } = setup(WORKSPACE, "running");
    h.run.mockRejectedValue(new Error("AX stopped execution has no durable exit receipt; cleanup remains unconfirmed"));
    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("no durable exit receipt");
  });
});

describe("terminal cleanup without a reservation row otherwise (unchanged)", () => {
  it.each([
    ["a workspace stage not started yet", WORKSPACE, "prepared", {}],
    ["a workspace stage that exited", WORKSPACE, "exited", {}],
    ["a native agent execution (its rows are released only after it exited)", AGENT, "running", {}],
    ["a controlled runtime's workspace stage", WORKSPACE, "running", { controlledRuntime: { phase: "running" } }],
  ] as const)("does nothing for %s", async (_name, executionId, phase, extra) => {
    const { input } = setup(executionId, phase, extra);
    expect(await cleanupTaskAxNativeAgent(input)).toBe("no-reservation");
    expect(h.run).not.toHaveBeenCalled();
  });
});
