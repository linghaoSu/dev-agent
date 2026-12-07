// Phase 2 2.3-6a: a business task's read of a source task's Codex session history on AX (prepareAxTaskSessionHistory).
//
// No module is mocked. The Guest is a stand-in serving the source execution's files from a map (as
// tests/ax-session-history.test.ts does), and the store is a stand-in returning the source task; the real
// recoverAxExecution, readAxExecutionSessionHistory (request, manifest and rollout checks, cwd rewrite, redaction),
// readAxMrAgentResult and sameAxExecution run underneath.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { prepareAxTaskSessionHistory } from "../apps/server/src/runtime/ax/session/ax-task-session-history.ts";

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const HEAD = "b".repeat(40);
const SOURCE_WORKSPACE = "/workspace/.ci-agent-runtime/repositories/1-mr-3";
const VIEW_WORKSPACE = "/workspace/.ci-agent-runtime/repositories/1-commits-view-task";

function fixture(sourceKind: unknown = "exec") {
  const request = { version: 1, executionId: "agent-review-1", cwd: SOURCE_WORKSPACE, env: { CI_AGENT_RUNNER_AGENT: "codex" }, files: [] };
  const raw = JSON.stringify(request);
  const execution = { task: { name: "review-sandbox", atespace: "validation" }, executionId: request.executionId,
    requestHash: hash(raw), requestPath: "/workspace/requests/review.json", directory: "/workspace/.ci-agent/executions/agent-review-1" };
  const providerResolved = { actual: "default", credentialId: "credential-a" };
  // The review that ran on AX: its sandbox, its exited checkpoint and its completed agent result (every AX agent stage writes one).
  const source: Task = { id: "review-task", agent: "codex", status: "COMPLETED", trigger: "SLASH_REVIEW", dedupeKey: "review", createdAt: "2026-11-30T00:00:00Z",
    project: { id: 1, pathWithNamespace: "test/project" }, mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main" },
    headSha: HEAD, generation: 2, workspacePath: SOURCE_WORKSPACE, triggerActor: { gitlabUserId: 7, username: "reviewer" },
    runnerExecution: { backend: "ax", phase: "exited", revision: 3, exitCode: 0, offsets: { stdout: 0, stderr: 0 }, execution: structuredClone(execution) },
    payload: { providerResolved, runnerSandbox: { version: 1, backend: "ax", name: "review-sandbox", atespace: "validation", image: "runner:1" },
      axNativeResult: { ...structuredClone(execution), agentResult: { execution: structuredClone(execution), exitCode: 0, providerResolved } } } } as Task;
  // The view resuming it: opened by another user (no user check for a business task).
  const view: Task = { ...structuredClone(source), id: "view-task", trigger: "MR_REVIEW_VIEW", status: "RUNNING", dedupeKey: "view",
    triggerActor: { gitlabUserId: 9, username: "reader" }, runnerExecution: undefined, payload: {} } as Task;
  const content = Buffer.from([
    { timestamp: "2026-11-30T00:00:00Z", type: "session_meta", payload: { id: "review-session", cwd: SOURCE_WORKSPACE, source: sourceKind, originator: "codex_exec" } },
    { type: "turn_context", payload: { cwd: SOURCE_WORKSPACE } },
    { type: "event_msg", payload: { message: "reviewed the change" } },
  ].map(line => JSON.stringify(line)).join("\n") + "\n");
  const manifest = { version: 1, executionId: execution.executionId, requestHash: execution.requestHash, agent: "codex", cwd: SOURCE_WORKSPACE,
    status: "available", files: [{ path: ".codex/sessions/2026/11/30/review-session.jsonl", sessionId: "review-session", sha256: hash(content), content: content.toString("base64") }] };
  const files = new Map<string, Buffer>([[execution.requestPath, Buffer.from(raw)],
    [`${execution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 }))],
    [`${execution.directory}/stdout.log`, Buffer.alloc(0)], [`${execution.directory}/stderr.log`, Buffer.alloc(0)],
    [`${execution.directory}/session-history.json`, Buffer.from(JSON.stringify(manifest))]]);
  let current: Task | undefined = source;
  const store = { getTask: vi.fn(async (id: string) => (current && id === current.id ? structuredClone(current) : undefined)) };
  const reads: string[] = [];
  const state = { failRead: undefined as Error | undefined, onRead: undefined as (() => void) | undefined };
  const guest = { readFile: async function* (_ref: unknown, filename: string) {
    reads.push(filename);
    state.onRead?.();
    if (state.failRead) throw state.failRead;
    const value = files.get(filename);
    if (!value) throw Object.assign(new Error("not found"), { code: 5 });
    yield value;
  } } as unknown as AxGuestClient;
  const input = { store, guest, task: view, sourceTaskId: source.id, credentialId: "credential-a" as string | undefined,
    workspace: VIEW_WORKSPACE, currentSecrets: [] as string[] };
  /** Retention's end state (runtime/ax/task/retention.ts deleteClaimedSandbox): runnerSandbox and runnerExecution gone, the agent result kept. */
  const reclaim = () => {
    const { runnerSandbox: _sandbox, ...payload } = source.payload as Record<string, unknown>;
    current = { ...structuredClone(source), payload, runnerExecution: undefined };
  };
  return { source, view, input, files, reads, state, reclaim, execution, setSource: (task: Task | undefined) => { current = task; } };
}

describe("prepareAxTaskSessionHistory (2.3-6a)", () => {
  it("resumes the source's main conversation for another user's view, rewritten into the view's workspace", async () => {
    const f = fixture();
    const history = await prepareAxTaskSessionHistory(f.input);
    expect(history).toMatchObject({ status: "resumed", sessionId: "review-session" });
    if (history.status !== "resumed") throw new Error("expected a resumed conversation");
    const [meta, context] = history.files[0]!.content.toString().trim().split("\n").map(line => JSON.parse(line));
    expect(meta.payload).toMatchObject({ cwd: VIEW_WORKSPACE, ciAgent: { taskId: "review-task", headSha: HEAD, generation: 2, credentialId: "credential-a" } });
    // A business task has no user Session: no user or Session id is recorded.
    expect(meta.payload.ciAgent).not.toHaveProperty("gitlabUserId");
    expect(meta.payload.ciAgent).not.toHaveProperty("agentSessionId");
    expect(context.payload.cwd).toBe(VIEW_WORKSPACE);
    expect(f.reads).toContain(f.execution.requestPath);
  });

  it("does not resume a subagent rollout from the same execution workspace", async () => {
    const f = fixture({ subagent: "review helper" });
    expect(await prepareAxTaskSessionHistory(f.input))
      .toEqual({ status: "fresh", reason: "source_has_no_main_conversation", files: [] });
  });

  it("keeps private raw history out of a public AX MR ask even after the source was reported", async () => {
    const f = fixture();
    f.setSource({ ...f.source, reportStatus: "REPORTED", reportableHeadSha: HEAD, reportableGeneration: 2 });
    f.input.task = { ...f.view, trigger: "SESSION_ASK" };
    expect(await prepareAxTaskSessionHistory(f.input))
      .toEqual({ status: "fresh", reason: "source_history_not_publishable_to_mr", files: [] });
    expect(f.input.store.getTask).not.toHaveBeenCalled();
    expect(f.reads).toEqual([]);
  });

  it.each(["COMPLETED_WITH_POLICY_VIOLATION", "FAILED"] as const)("reads a source that ended %s, as Docker never reads the source's status", async (status) => {
    const f = fixture();
    f.setSource({ ...f.source, status });
    expect(await prepareAxTaskSessionHistory(f.input)).toMatchObject({ status: "resumed", sessionId: "review-session" });
  });

  it("does not count an unknown current credential as a different one (Docker's dual non-empty rule)", async () => {
    const f = fixture();
    expect(await prepareAxTaskSessionHistory({ ...f.input, credentialId: undefined })).toMatchObject({ status: "resumed" });
  });

  type Case = [string, (f: ReturnType<typeof fixture>) => void, string];
  const cases: Case[] = [
    ["the resuming task is not Codex", (f) => { f.input.task = { ...f.view, agent: "claude" } as Task; }, "agent_has_no_history_adapter"],
    ["the source task is gone", (f) => f.setSource(undefined), "source_task_missing"],
    ["the source is not Codex", (f) => f.setSource({ ...f.source, agent: "claude" } as Task), "source_agent_differs"],
    ["the source is of another generation", (f) => f.setSource({ ...f.source, generation: 1 }), "source_generation_differs"],
    ["the source has another head", (f) => f.setSource({ ...f.source, headSha: "c".repeat(40) }), "source_head_differs_or_unknown"],
    ["the source has no head", (f) => f.setSource({ ...f.source, headSha: undefined }), "source_head_differs_or_unknown"],
    ["both credentials are known and differ", (f) => { f.input.credentialId = "credential-b"; }, "source_credential_differs"],
    ["the source never ran on AX", (f) => f.setSource({ ...f.source, runnerExecution: undefined, payload: { providerResolved: (f.source.payload as any).providerResolved } }), "source_not_run_on_ax"],
    ["the source has a sandbox but no completed agent result", (f) => {
      const { axNativeResult: _native, ...payload } = f.source.payload as Record<string, unknown>;
      f.setSource({ ...f.source, payload });
    }, "source_execution_not_confirmed"],
    ["the source is still running", (f) => f.setSource({ ...f.source, status: "RUNNING" }), "source_execution_not_confirmed"],
    ["the source's last execution has not exited", (f) => f.setSource({ ...f.source, runnerExecution: { ...f.source.runnerExecution!, phase: "running" } }), "source_execution_not_confirmed"],
    ["the source's sandbox was reclaimed", (f) => f.reclaim(), "source_sandbox_reclaimed"],
  ];
  it.each(cases)("starts no history when %s, before reading anything", async (_name, arrange, reason) => {
    const f = fixture();
    arrange(f);
    expect(await prepareAxTaskSessionHistory(f.input)).toEqual({ status: "fresh", reason, files: [] });
    expect(f.reads).toEqual([]);
  });

  it.each([
    ["another merge request", (f: ReturnType<typeof fixture>) => f.setSource({ ...f.source, mergeRequest: { ...f.source.mergeRequest!, iid: 4 } })],
    ["another project", (f: ReturnType<typeof fixture>) => f.setSource({ ...f.source, project: { id: 2, pathWithNamespace: "test/other" } })],
    ["the resuming task itself", (f: ReturnType<typeof fixture>) => { f.input.sourceTaskId = f.view.id; f.setSource({ ...f.source, id: f.view.id }); }],
    ["a malformed agent result", (f: ReturnType<typeof fixture>) => f.setSource({ ...f.source, payload: { ...(f.source.payload as object), axNativeResult: { agentResult: {} } } })],
    ["an agent result from another sandbox", (f: ReturnType<typeof fixture>) => f.setSource({ ...f.source,
      payload: { ...(f.source.payload as object), runnerSandbox: { ...(f.source.payload as any).runnerSandbox, name: "other-sandbox" } } })],
  ])("refuses %s before reading anything", async (_name, arrange) => {
    const f = fixture();
    arrange(f);
    await expect(prepareAxTaskSessionHistory(f.input)).rejects.toThrow("AX task session history source is invalid or its identity changed");
    expect(f.reads).toEqual([]);
  });

  it("reports the reclaim when the read fails because the sandbox was deleted meanwhile", async () => {
    const f = fixture();
    f.state.failRead = new Error("guest connection lost");
    f.state.onRead = () => f.reclaim();
    expect(await prepareAxTaskSessionHistory(f.input)).toEqual({ status: "fresh", reason: "source_sandbox_reclaimed", files: [] });
  });

  it("throws a failed read when the sandbox is still there (never a quiet cold start)", async () => {
    const f = fixture();
    f.state.failRead = new Error("guest connection lost");
    await expect(prepareAxTaskSessionHistory(f.input)).rejects.toThrow("guest connection lost");
  });

  it("throws the Guest's own error object, unwrapped (ax-source-sandbox-read.ts relies on it to tell a read it must lease)", async () => {
    class ReadSentinel extends Error {}
    const f = fixture();
    const sentinel = new ReadSentinel("first read");
    f.state.failRead = sentinel;
    await expect(prepareAxTaskSessionHistory(f.input)).rejects.toBe(sentinel);
  });

  it("reports a missing history as the reclaim when the sandbox went away, and as not exported when it did not", async () => {
    const reclaimed = fixture();
    reclaimed.files.delete(`${reclaimed.execution.directory}/session-history.json`);
    reclaimed.state.onRead = () => { if (reclaimed.reads.at(-1)?.endsWith("session-history.json")) reclaimed.reclaim(); };
    expect(await prepareAxTaskSessionHistory(reclaimed.input)).toMatchObject({ status: "fresh", reason: "source_sandbox_reclaimed" });

    const kept = fixture();
    kept.files.delete(`${kept.execution.directory}/session-history.json`);
    expect(await prepareAxTaskSessionHistory(kept.input)).toMatchObject({ status: "fresh", reason: "source_history_not_exported" });
  });

  it("refuses a history whose source changed during the read, but keeps one read before a reclaim", async () => {
    const changed = fixture();
    changed.state.onRead = () => changed.setSource({ ...changed.source, payload: { ...(changed.source.payload as object),
      providerResolved: { actual: "default", credentialId: "credential-c" } } });
    await expect(prepareAxTaskSessionHistory(changed.input)).rejects.toThrow("AX task session history source is invalid or its identity changed");

    // The files were checked against the execution's hashes; the reclaim after them does not change what was read.
    const later = fixture();
    later.state.onRead = () => { if (later.reads.at(-1)?.endsWith("session-history.json")) later.reclaim(); };
    expect(await prepareAxTaskSessionHistory(later.input)).toMatchObject({ status: "resumed", sessionId: "review-session" });
  });
});

describe("prepareAxTaskSessionHistory's only caller is the source sandbox reader (2.3-6b-1), itself unwired until 2.3-6b-3", () => {
  it("is referenced in apps/server/src by its own file and ax-source-sandbox-read.ts only", () => {
    const root = new URL("../apps/server/src/", import.meta.url).pathname;
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"));
    const callers = files.filter((file) => file !== path.join("runtime", "ax", "session", "ax-task-session-history.ts") && readFileSync(path.join(root, file), "utf8").includes("prepareAxTaskSessionHistory"));
    expect(callers).toEqual([path.join("runtime", "ax", "session", "ax-source-sandbox-read.ts")]);
  });
});
