// !658 review: the native AX agent path hands the Worker's output callback to runAxExecution, which calls it with each
// row it persists (tests/ax-execution.test.ts). The Worker parses a round's output from it: on AX nothing else carries it.
//
// Mocked modules (paths as in tests/ax-task-agent-fork.test.ts, checked against ax-task-agent.ts's imports):
// - ../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts: the reservation, its binding to the execution and its release;
// - ../apps/server/src/runtime/ax/credentials/ax-credential-files.ts: the native credential files;
// - ../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts: the execution's credential tokens (read from its sandbox in production) and
//   the refreshed credential's writeback;
// - ../packages/runner/src/ax/execution.ts ("@ci-agent/runner/src/ax/execution.ts"): prepareAxAgentExecution;
// - ../apps/server/src/runtime/ax/execution/checkpoint.ts: runAxExecution records its input, then refuses.
// runTaskAxNativeAgent itself runs for real up to runAxExecution.
import { describe, expect, it, vi } from "vitest";

import { runTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AX_ROUND_OUTPUT_MAX_BYTES } from "../apps/server/src/runtime/ax/execution/round-output.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { credentialServerDir } from "../apps/server/src/credential-dirs.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

const h = vi.hoisted(() => ({ acquire: vi.fn(), unstarted: vi.fn(), bind: vi.fn(), release: vi.fn(), credentialFiles: vi.fn(),
  tokens: vi.fn(), refresh: vi.fn(), prepare: vi.fn(), prepareEvidence: vi.fn(), run: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  acquireAxCredentialReservation: h.acquire, releaseAxUnstartedCredentialReservation: h.unstarted, bindAxCredentialExecution: h.bind,
  releaseAxCredentialReservation: h.release }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-files.ts", async (original) => ({ ...await original<object>(), prepareAxCredentialFiles: h.credentialFiles }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts", async (original) => ({ ...await original<object>(),
  readAxExecutionCredentialTokens: h.tokens, persistAxCredentialRefresh: h.refresh }));
vi.mock("../packages/runner/src/ax/execution.ts", async (original) => ({ ...await original<object>(), prepareAxAgentExecution: h.prepare, prepareAxCodexEvidenceExecution: h.prepareEvidence }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: h.run }));

const WORKSPACE = `${AX_WORKSPACE_ROOT}/repositories/1-commits-view-task`;
const config = { credentialsRoot: "/srv/credentials" } as AppConfig;
const STOP = "execution input recorded";

const REFRESHED = "synthetic-refreshed-access-token-0123456789";

/** Runs the native stage of a review view task up to the end, with `run` standing for runAxExecution. */
async function runStage(run: (input: { onPersistedOutput?: (stream: "stdout" | "stderr", chunk: string) => void }) => Promise<number>,
  options: { withOutput?: boolean; privateOutput?: string; receiptHash?: string; ownerCurrent?: boolean } = {}) {
  vi.clearAllMocks();
  h.acquire.mockResolvedValue({ token: "reservation-token", executionJson: null });
  const privateQuestion = options.privateOutput !== undefined;
  h.credentialFiles.mockResolvedValue({ env: {}, privateFiles: privateQuestion ? [{ path: ".codex/auth.json", content: "{}" }] : [] });
  const execution = { task: { name: "sandbox", atespace: "space" }, executionId: "agent-x", requestHash: "a".repeat(64),
    requestPath: "/workspace/execution/inputs/123e4567-e89b-12d3-a456-426614174000/request.json", directory: "/workspace/execution" };
  h.prepare.mockResolvedValue(execution);
  h.prepareEvidence.mockResolvedValue(execution);
  h.bind.mockResolvedValue(undefined);
  h.release.mockResolvedValue(undefined);
  h.refresh.mockResolvedValue(undefined);
  // Before the run the sandbox holds the credential it started with; after it, the token the agent refreshed.
  h.tokens.mockReset();
  h.tokens.mockResolvedValueOnce([]).mockResolvedValue([REFRESHED]);
  h.run.mockImplementation(run);
  // A review view task: read-only, so its native stage holds no MR writer (2.3-2).
  const task = { id: "view-task", status: "RUNNING", runOwner: "owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
    trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "fe/app" }, mergeRequest: { iid: 3 }, workspacePath: WORKSPACE,
    payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "cred-1" } } };
  const getTask = vi.fn(async () => privateQuestion ? {
    ...task, privateReviewQuestion: true, trigger: "SESSION_ASK",
    ...(h.run.mock.calls.length ? { runnerExecution: { execution, phase: "exited", exitCode: 0,
      offsets: { stdout: Buffer.byteLength(options.privateOutput!), stderr: 0 } } } : {}),
  } : task);
  const injection = { credentialId: "cred-1", agent: "codex" as const, method: "oauth" as const,
    hostDir: "/host/credentials/cred-1", serverDir: credentialServerDir(config, "cred-1") };
  const order: string[] = [];
  const redactStoredTaskText = vi.fn(async (_taskId: string, redactors: { text: { redact(text: string): string } }) => {
    order.push("sweep");
    return { logScanTruncated: false, redactors };
  });
  const output: Array<[string, string]> = [];
  const onOutput = vi.fn((stream: string, chunk: string) => { order.push("output"); output.push([stream, chunk]); });
  const addLog = vi.fn(async () => undefined);
  const storeAnswer = vi.fn(async () => { order.push("stage"); return true; });
  const readFile = vi.fn(async function* (_ref: unknown, filename: string) {
    if (filename.endsWith("/result.json")) {
      yield Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: options.receiptHash ?? execution.requestHash, exitCode: 0 }));
      return;
    }
    yield Buffer.from(options.privateOutput!);
  });
  const stage = runTaskAxNativeAgent({
    store: { getTask, redactStoredTaskText, addLog } as never,
    db: { $queryRaw: vi.fn(async () => [{ now: new Date() }]),
      agentCredential: { findUnique: vi.fn(async () => ({ id: "cred-1", agent: "codex", method: "oauth", disabledReason: null, storageDir: null })) } } as never,
    config, guest: { readFile } as never, taskRef: { name: "sandbox", atespace: "space" }, taskId: task.id, runOwner: "owner",
    stage: privateQuestion ? "initial" : "round-g1",
    ...(privateQuestion ? { evidenceOnly: true, privateQuestion: { stage: storeAnswer, stillCurrent: async () => options.ownerCurrent ?? true } } : {}),
    options: { taskId: task.id, agent: "codex", workspaceContainerPath: WORKSPACE, projectPath: "fe/app", prompt: "group round" } as never,
    injection, timeoutMs: 1000, redactor: createTaskRedactor({ secrets: [] }), ...(options.withOutput === false || privateQuestion ? {} : { onOutput }),
  });
  return { stage, onOutput, output, order, redactStoredTaskText, addLog, storeAnswer, readFile, execution };
}

describe("runTaskAxNativeAgent hands the output to its caller (!658 review, !662 review)", () => {
  it("gives runAxExecution an output callback", async () => {
    const f = await runStage(async () => { throw new Error(STOP); });
    await expect(f.stage).rejects.toThrow();
    expect(h.run).toHaveBeenCalledOnce();
    expect(typeof (h.run.mock.calls[0]![0] as { onPersistedOutput?: unknown }).onPersistedOutput).toBe("function");
    expect(f.onOutput).not.toHaveBeenCalled();
  });

  it("hands the output on only after the exit's sweep, redacted with the token the agent refreshed during the run", async () => {
    const f = await runStage(async (input) => {
      // Persisted while the run's redactor did not know the refreshed token yet.
      input.onPersistedOutput?.("stdout", `{"type":"item.completed","item":{"type":"agent_message","text":"token ${REFRESHED}"}}\n`);
      return 0;
    });
    expect(await f.stage).toBe(0);
    expect(f.order).toEqual(["sweep", "output"]);
    // The log is swept with it; what the round parses (and builds the view from) never carries it.
    expect(f.redactStoredTaskText.mock.calls[0]![1].text.redact(`token ${REFRESHED}`)).not.toContain(REFRESHED);
    expect(f.output).toHaveLength(1);
    expect(f.output[0]![0]).toBe("stdout");
    expect(f.output[0]![1]).not.toContain(REFRESHED);
    expect(f.output[0]![1]).toContain("agent_message");
  });

  it("holds nothing for a caller that parses no output (an ordinary review or fix): no callback reaches runAxExecution", async () => {
    const f = await runStage(async () => 0, { withOutput: false });
    expect(await f.stage).toBe(0);
    expect((h.run.mock.calls[0]![0] as { onPersistedOutput?: unknown }).onPersistedOutput).toBeUndefined();
  });

  it("holds the output within each stream's bound: the stdout answer survives a later flood of stderr, a cut is logged", async () => {
    const big = "x".repeat(AX_ROUND_OUTPUT_MAX_BYTES.stdout / 2) + "\n";
    const f = await runStage(async (input) => {
      for (const chunk of [`first ${big}`, `second ${big}`, `third ${big}`, "final answer\n"]) input.onPersistedOutput?.("stdout", chunk);
      for (let i = 0; i < 4; i += 1) input.onPersistedOutput?.("stderr", "e".repeat(1024 * 1024) + "\n");
      return 0;
    });
    expect(await f.stage).toBe(0);
    const stdout = f.output.filter(([stream]) => stream === "stdout").map(([, chunk]) => chunk);
    expect(stdout.some((chunk) => chunk.startsWith("first "))).toBe(false);
    expect(stdout.at(-1)).toBe("final answer\n");
    expect(stdout.reduce((total, chunk) => total + Buffer.byteLength(chunk), 0)).toBeLessThanOrEqual(AX_ROUND_OUTPUT_MAX_BYTES.stdout);
    expect(f.output.filter(([stream]) => stream === "stderr").reduce((total, [, chunk]) => total + Buffer.byteLength(chunk), 0))
      .toBeLessThanOrEqual(AX_ROUND_OUTPUT_MAX_BYTES.stderr);
    expect(f.addLog).toHaveBeenCalledWith("view-task", "system", expect.stringContaining("AX round output exceeded 16 MiB on stdout"));
  });
});

describe("private native output", () => {
  const output = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `private final ${REFRESHED}` } }) + "\n";

  it("reads the same sealed output from byte zero, stages a scrubbed answer and then releases the credential", async () => {
    const f = await runStage(async () => 0, { privateOutput: output });
    await expect(f.stage).resolves.toBe(0);
    expect(f.storeAnswer).toHaveBeenCalledWith("view-task", "owner", f.execution, "private final [REDACTED]");
    expect(h.acquire).toHaveBeenCalledOnce();
    expect(h.acquire.mock.calls[0]?.[1]).not.toHaveProperty("mrWriter");
    expect(f.storeAnswer.mock.invocationCallOrder[0]).toBeLessThan(h.refresh.mock.invocationCallOrder[0]!);
    expect(h.refresh.mock.invocationCallOrder[0]).toBeLessThan(h.release.mock.invocationCallOrder[0]!);
    expect(f.redactStoredTaskText).not.toHaveBeenCalled();
    expect(f.addLog).not.toHaveBeenCalled();
    expect(f.onOutput).not.toHaveBeenCalled();
  });

  it("releases a confirmed exit with no final answer for the worker to fail privately", async () => {
    const f = await runStage(async () => 0, { privateOutput: '{"type":"thread.started"}\n' });
    await expect(f.stage).resolves.toBe(0);
    expect(f.storeAnswer).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
    expect(f.addLog).not.toHaveBeenCalled();
  });

  it("releases a new unbound reservation if the owner scope changed before dispatch", async () => {
    const f = await runStage(async () => 0, { privateOutput: output, ownerCurrent: false });
    await expect(f.stage).rejects.toThrow("Private question scope changed before AX execution");
    expect(h.bind).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
    expect(h.unstarted).toHaveBeenCalledOnce();
    expect(h.acquire).toHaveBeenCalledOnce();
    expect(h.unstarted.mock.calls[0]?.[1]).not.toHaveProperty("mrWriter");
    expect(f.storeAnswer).not.toHaveBeenCalled();
  });

  it("never reads answer text for a different receipt", async () => {
    const f = await runStage(async () => 0, { privateOutput: output, receiptHash: "b".repeat(64) });
    await expect(f.stage).rejects.toThrow("Private AX answer could not be verified");
    expect(f.readFile).toHaveBeenCalledOnce();
    expect(f.storeAnswer).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });
});
