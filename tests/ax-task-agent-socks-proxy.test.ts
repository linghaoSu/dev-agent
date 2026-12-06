// The native AX agent path hands the configured upstream SOCKS proxy (AX_SOCKS_PROXY_FILE, read by
// prepareAxCredentialFiles) to prepareAxAgentExecution as `socksProxyUrl`, so docker/ax-execute.mjs starts its loopback
// CONNECT adapter and sets HTTP(S)_PROXY / ALL_PROXY for the agent. Without it the agent connects directly.
//
// Mocked modules (as in tests/ax-task-agent-fork.test.ts, checked against ax-task-agent.ts's imports):
// - ../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts: the reservation, its unstarted release and the execution binding
//   (their transactions run against PostgreSQL in ax-credential-reservation.integration.test.ts);
// - ../apps/server/src/runtime/ax/credentials/ax-credential-files.ts: the native credential files and the proxy URL they carry;
// - ../packages/runner/src/ax/execution.ts ("@ci-agent/runner/src/ax/execution.ts" in ax-task-agent.ts):
//   prepareAxAgentExecution records its input, then refuses, so the stage stops before any run.
// runTaskAxNativeAgent itself runs for real up to that call.
import { describe, expect, it, vi } from "vitest";

import { runTaskAxNativeAgent, taskAxAgentExecutionId } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { credentialServerDir } from "../apps/server/src/credential-dirs.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

const h = vi.hoisted(() => ({ acquire: vi.fn(), unstarted: vi.fn(), bind: vi.fn(), credentialFiles: vi.fn(), prepare: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  acquireAxCredentialReservation: h.acquire, releaseAxUnstartedCredentialReservation: h.unstarted, bindAxCredentialExecution: h.bind }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-files.ts", async (original) => ({ ...await original<object>(), prepareAxCredentialFiles: h.credentialFiles }));
vi.mock("../packages/runner/src/ax/execution.ts", async (original) => ({ ...await original<object>(), prepareAxAgentExecution: h.prepare }));

const WORKSPACE = `${AX_WORKSPACE_ROOT}/repositories/1-merge-request-3`;
const config = { credentialsRoot: "/srv/credentials" } as AppConfig;
const STOP = "stage stopped here";
const PROXY = "socks5://proxy-user:proxy-pass@proxy.example:1080";

function runStage(task: Record<string, unknown>) {
  const injection = { credentialId: "cred-1", agent: "codex" as const, method: "oauth" as const,
    hostDir: "/host/credentials/cred-1", serverDir: credentialServerDir(config, "cred-1") };
  return runTaskAxNativeAgent({
    store: { getTask: vi.fn(async () => task) } as never,
    db: { $queryRaw: vi.fn(async () => [{ now: new Date() }]),
      agentCredential: { findUnique: vi.fn(async () => ({ id: "cred-1", agent: "codex", method: "oauth", disabledReason: null, storageDir: null })) } } as never,
    config, guest: {} as never, taskRef: { name: "sandbox", atespace: "space" }, taskId: task.id as string, runOwner: "owner", stage: "initial",
    options: { taskId: task.id, agent: "codex", workspaceContainerPath: WORKSPACE, projectPath: "fe/app", prompt: "issue plan" } as never,
    injection, timeoutMs: 1000, redactor: createTaskRedactor({ secrets: [] }),
  });
}

// An Issue plan task: it holds no MR writer in its native stage, so only the credential reservation is involved.
function issueTask(extra: Record<string, unknown> = {}) {
  return { id: "issue-task", status: "RUNNING", runOwner: "owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
    trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project: { id: 1, pathWithNamespace: "fe/app" }, issue: { iid: 7 }, workspacePath: WORKSPACE,
    payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "cred-1" } }, ...extra };
}

async function preparedInput(credentialFiles: Record<string, unknown>) {
  vi.clearAllMocks();
  h.acquire.mockResolvedValue({ token: "reservation-token", executionJson: null });
  h.credentialFiles.mockResolvedValue(credentialFiles);
  h.prepare.mockRejectedValue(new Error(STOP));
  await expect(runStage(issueTask())).rejects.toThrow(STOP);
  expect(h.prepare).toHaveBeenCalledOnce();
  return h.prepare.mock.calls[0]![2] as Record<string, unknown>;
}

describe("runTaskAxNativeAgent hands the AX SOCKS proxy to the execution", () => {
  it("passes socksProxyUrl when AX_SOCKS_PROXY_FILE is configured, outside env and private files", async () => {
    const prepared = await preparedInput({ env: { CODEX_HOME: "/private/.codex" }, privateFiles: [{ path: ".codex/auth.json", content: "{}" }], socksProxyUrl: PROXY });
    expect(prepared.socksProxyUrl).toBe(PROXY);
    // ax-execute.mjs refuses the URL inside the request: it must not travel in env or as a private file.
    expect(JSON.stringify(prepared.env)).not.toContain(PROXY);
    expect(JSON.stringify(prepared.privateFiles)).not.toContain(PROXY);
  });

  it("passes no socksProxyUrl when no proxy is configured", async () => {
    const prepared = await preparedInput({ env: {}, privateFiles: [{ path: ".codex/auth.json", content: "{}" }] });
    expect("socksProxyUrl" in prepared).toBe(false);
  });

  it("recovers a sealed execution as it is: no new preparation, so neither credentials nor the proxy are read again", async () => {
    vi.clearAllMocks();
    const executionId = taskAxAgentExecutionId("issue-task", "initial");
    const sealed = { task: { name: "sandbox", atespace: "space" }, executionId, requestHash: "a".repeat(64),
      requestPath: `${AX_WORKSPACE_ROOT}/.ci-agent/executions/${executionId}/inputs/x/request.json`,
      directory: `${AX_WORKSPACE_ROOT}/.ci-agent/executions/${executionId}` };
    h.acquire.mockResolvedValue({ token: "reservation-token", executionJson: sealed });
    h.bind.mockRejectedValue(new Error(STOP));
    await expect(runStage(issueTask({ runnerExecution: { backend: "ax", execution: sealed, phase: "running", revision: 3, offsets: { stdout: 0, stderr: 0 } } })))
      .rejects.toThrow(STOP);
    expect(h.bind).toHaveBeenCalledOnce();
    expect(h.bind.mock.calls[0]![2]).toBe(sealed);
    expect(h.credentialFiles).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
  });
});
