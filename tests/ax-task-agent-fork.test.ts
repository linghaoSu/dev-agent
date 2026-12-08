// Phase 2 2.3-6b-2: the native AX agent path hands a round's fork session to prepareAxAgentExecution.
//
// Mocked modules (paths as in tests/ax-task-provider-agent.test.ts, checked against ax-task-agent.ts's imports):
// - ../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts: the reservation and its unstarted release (their transactions run
//   against PostgreSQL in ax-credential-reservation.integration.test.ts);
// - ../apps/server/src/runtime/ax/credentials/ax-credential-files.ts: the native credential files;
// - ../packages/runner/src/ax/execution.ts ("@ci-agent/runner/src/ax/execution.ts" in ax-task-agent.ts):
//   prepareAxAgentExecution records its input, then refuses, so the stage stops before any run.
// runTaskAxNativeAgent itself runs for real up to that call: the claim, stage and credential checks.
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { TaskExecutionStartInput } from "../apps/server/src/ports/task-execution-start.ts";
import { runTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { credentialServerDir } from "../apps/server/src/credential-dirs.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { BatchExecutionOptions } from "../packages/runner/src/agent-runner.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

const h = vi.hoisted(() => ({ acquire: vi.fn(), unstarted: vi.fn(), credentialFiles: vi.fn(), prepare: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  acquireAxCredentialReservation: h.acquire, releaseAxUnstartedCredentialReservation: h.unstarted }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-files.ts", async (original) => ({ ...await original<object>(), prepareAxCredentialFiles: h.credentialFiles }));
vi.mock("../packages/runner/src/ax/execution.ts", async (original) => ({ ...await original<object>(), prepareAxAgentExecution: h.prepare }));

const WORKSPACE = `${AX_WORKSPACE_ROOT}/repositories/1-commits-view-task`;
const config = { credentialsRoot: "/srv/credentials" } as AppConfig;
const STOP = "prepared input recorded";

async function prepareInput(extra: Partial<Parameters<typeof runTaskAxNativeAgent>[0]["options"]>) {
  vi.clearAllMocks();
  h.acquire.mockResolvedValue({ token: "reservation-token", executionJson: null });
  h.credentialFiles.mockResolvedValue({ env: {}, privateFiles: [] });
  h.prepare.mockRejectedValue(new Error(STOP));
  // A review view task: read-only, so its native stage holds no MR writer (2.3-2).
  const task = { id: "view-task", status: "RUNNING", runOwner: "owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
    trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "fe/app" }, mergeRequest: { iid: 3 }, workspacePath: WORKSPACE,
    payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "cred-1" } } };
  const injection = { credentialId: "cred-1", agent: "codex" as const, method: "oauth" as const,
    hostDir: "/host/credentials/cred-1", serverDir: credentialServerDir(config, "cred-1") };
  await expect(runTaskAxNativeAgent({
    store: { getTask: vi.fn(async () => task) } as never,
    db: { $queryRaw: vi.fn(async () => [{ now: new Date() }]),
      agentCredential: { findUnique: vi.fn(async () => ({ id: "cred-1", agent: "codex", method: "oauth", disabledReason: null, storageDir: null })) } } as never,
    config, guest: {} as never, taskRef: { name: "sandbox", atespace: "space" }, taskId: task.id, runOwner: "owner", stage: "round-g1",
    options: { taskId: task.id, agent: "codex", workspaceContainerPath: WORKSPACE, projectPath: "fe/app", prompt: "group round",
      runnerImage: "test-runner", ...extra },
    injection, timeoutMs: 1000, redactor: createTaskRedactor({ secrets: [] }),
  })).rejects.toThrow(STOP);
  // The unstarted reservation is released when preparing fails.
  expect(h.unstarted).toHaveBeenCalledOnce();
  expect(h.prepare).toHaveBeenCalledOnce();
  return h.prepare.mock.calls[0]![2] as Record<string, unknown>;
}

describe("runTaskAxNativeAgent hands a round's sessions to prepareAxAgentExecution (2.3-6b-2)", () => {
  it("uses only the common batch options on the application task-start port", () => {
    expectTypeOf<TaskExecutionStartInput["options"]>().toEqualTypeOf<BatchExecutionOptions>();
  });

  it("normalizes the legacy fork session at the AX edge", async () => {
    const prepared = await prepareInput({ codexForkSessionId: "parent-session" });
    expect(prepared).toMatchObject({ agent: "codex", workspace: WORKSPACE, continuation: { kind: "fork", id: "parent-session" } });
    expect(prepared).not.toHaveProperty("codexForkSessionId");
    expect(prepared.codexResumeSessionId).toBeUndefined();
  });

  it("sends only the selected resume when the legacy resume and fork are both requested", async () => {
    expect(await prepareInput({ codexResumeSessionId: "resumed", codexForkSessionId: "legacy-parent",
      continuation: { kind: "fork", id: "intent-parent" } }))
      .toMatchObject({ continuation: { kind: "resume", id: "resumed" } });
  });

  it("passes no fork session for a round that forks nothing", async () => {
    expect((await prepareInput({})).continuation).toBeUndefined();
  });
});
