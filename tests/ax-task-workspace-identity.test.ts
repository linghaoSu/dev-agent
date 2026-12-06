import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import type { AxExecution } from "../packages/runner/src/ax/execution.ts";
import { createTaskRedactor, type Task } from "../packages/shared/src/index.ts";
import type { AxWorkspaceOperation } from "../apps/server/src/runtime/ax/workspace/ax-workspace-types.ts";
import { operateTaskAxWorkspace, workspaceIdentityInput } from "../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts";
import { AxDeterministicRefusalError } from "../apps/server/src/runtime/ax/task/refusal.ts";

/**
 * docs/design/ax-reclaim-d72.md fix plan MR-7 (state table R9d; debt-list D-74): the Issue push's actor OAuth token
 * stays in the uploaded input but not in the execution identity, so a reclaim after the token was refreshed matches the
 * sealed push and replays its result instead of failing with "AX workspace stage input changed". Everything that decides
 * where and what is pushed stays in the identity, and every other stage's identity is unchanged.
 */
const remote = vi.hoisted(() => ({ prepareOperation: vi.fn(), prepareExecution: vi.fn(), readResult: vi.fn(), run: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-workspace.ts", async (original) => ({
  ...await original<object>(),
  prepareAxWorkspaceOperation: remote.prepareOperation,
  prepareAxWorkspaceExecution: remote.prepareExecution,
  readAxWorkspaceOperationResult: remote.readResult,
}));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", () => ({ runAxExecution: remote.run }));


const WORKSPACE = "/workspace/.ci-agent-runtime/repositories/1-issue-1";
const HEAD = "a".repeat(40);
const PROJECT = { id: 1, pathWithNamespace: "group/project" };
const TASK_REF = { name: "task", atespace: "ci-agent" };
const CONFIG = { gitlabUrl: "https://gitlab.example.com", gitlabToken: "bot", defaultBranch: "main" };
const STAGE = "issue-commitIssue";

type CommitInput = Extract<AxWorkspaceOperation, { kind: "commitIssue" }>["input"];

function commit(token: string | undefined, patch: Partial<CommitInput> = {}): AxWorkspaceOperation {
  return { kind: "commitIssue", input: {
    project: PROJECT, issue: { iid: 1 }, workspacePath: WORKSPACE, branchName: "codex/issue-1", message: "Implement #1", body: "Closes #1",
    preparedHeadSha: HEAD, identity: { name: "Actor", email: "actor@example.com", source: "trigger" },
    ...(token === undefined ? {} : { auth: { token, username: "oauth2" } }), ...patch,
  } };
}

/** The algorithm ax-task-workspace.ts uses, spelled out: keys sorted recursively, then sha256. */
const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const prefix = (taskId: string, stage: string) => `ws-${sha256(`${taskId}\0${stage}\0operate`).slice(0, 24)}-`;

function harness(stage = STAGE) {
  let task = {
    id: "task-1", trigger: "ISSUE_PLANNED_IMPLEMENTATION", status: "RUNNING", agent: "codex", project: PROJECT, issue: { iid: 1 },
    runOwner: "owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString(), workspacePath: WORKSPACE, headSha: HEAD, payload: {},
  } as unknown as Task;
  const store = { getTask: vi.fn(async () => task), checkpointRunnerExecution: vi.fn() };
  const context = { store, guest: {} as AxGuestClient, taskId: task.id, runOwner: "owner", taskRef: TASK_REF, config: CONFIG, stage,
    timeoutMs: 10_000, redactor: createTaskRedactor({ secrets: [] }) };
  /** What runAxExecution leaves once the sealed execution has exited. */
  const exited = (execution: AxExecution) => {
    task = { ...task, runnerExecution: { backend: "ax", revision: 3, phase: "exited", exitCode: 0, offsets: { stdout: 0, stderr: 0 }, execution } } as Task;
  };
  return { context, exited };
}

beforeEach(() => {
  vi.clearAllMocks();
  remote.prepareOperation.mockImplementation(async (_guest, taskRef, executionId) => ({ executionId, task: taskRef, directory: `/x/${executionId}` }));
  remote.run.mockResolvedValue(0);
  remote.readResult.mockResolvedValue({ kind: "commitIssue", value: { branchName: "codex/issue-1", headSha: "c".repeat(40) } });
});

describe("AX Issue push identity without the actor token (D-72 MR-7, R9d)", () => {
  it("replays the sealed push on a reclaim after the token was refreshed: no new upload, no second push", async () => {
    const { context, exited } = harness();
    const first = await operateTaskAxWorkspace(context, commit("token-before-refresh"));
    expect(remote.prepareOperation).toHaveBeenCalledOnce();
    const [, , executionId, uploaded] = remote.prepareOperation.mock.calls[0]!;
    // The upload still carries the token the push uses.
    expect(uploaded.operation.input.auth).toEqual({ token: "token-before-refresh", username: "oauth2" });
    const execution = await remote.prepareOperation.mock.results[0]!.value as AxExecution;
    exited(execution);

    const second = await operateTaskAxWorkspace(context, commit("token-after-refresh"));

    // Same execution: nothing uploaded again; runAxExecution gets the sealed execution, which has exited, so its result is read back.
    expect(remote.prepareOperation).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledTimes(2);
    expect(remote.run.mock.calls[1]![0].execution).toBe(execution);
    expect(remote.run.mock.calls[1]![0].execution.executionId).toBe(executionId);
    expect(second).toEqual(first);
  });

  it.each([
    ["branch", { branchName: "codex/issue-1-other" }],
    ["commit message", { message: "Something else" }],
    ["commit body", { body: "Other body" }],
    ["Git identity", { identity: { name: "Someone", email: "someone@example.com", source: "approval" as const } }],
    ["credential username", { auth: { token: "token-after-refresh", username: "someone" } }],
  ])("still refuses a reclaim whose %s changed", async (_name, patch) => {
    const { context, exited } = harness();
    await operateTaskAxWorkspace(context, commit("token-before-refresh"));
    exited(await remote.prepareOperation.mock.results[0]!.value as AxExecution);
    const reclaim = operateTaskAxWorkspace(context, commit("token-after-refresh", patch));
    await expect(reclaim).rejects.toThrow("AX workspace stage input changed");
    // D-72 MR-4 (R4b): marked deterministic; the Worker fails it at once only because the earlier execution has exited.
    await expect(reclaim).rejects.toBeInstanceOf(AxDeterministicRefusalError);
    expect(remote.prepareOperation).toHaveBeenCalledOnce();
  });

  it("still refuses a reclaim that now pushes without the actor's credential", async () => {
    const { context, exited } = harness();
    await operateTaskAxWorkspace(context, commit("token-before-refresh"));
    exited(await remote.prepareOperation.mock.results[0]!.value as AxExecution);
    await expect(operateTaskAxWorkspace(context, commit(undefined))).rejects.toThrow("AX workspace stage input changed");
  });

  it("leaves only the token out of the identity, without touching the input", () => {
    const operation = commit("secret-token");
    const input = { config: CONFIG, operation };
    const before = structuredClone(input);
    const identity = workspaceIdentityInput(input) as typeof input;
    expect(input).toEqual(before);
    expect(JSON.stringify(identity)).not.toContain("secret-token");
    expect(identity).toEqual({ config: CONFIG, operation: { kind: "commitIssue", input: { ...(operation as Extract<AxWorkspaceOperation, { kind: "commitIssue" }>).input,
      auth: { username: "oauth2" } } } });
    // Fields checked against the task before identity (project, issue, workspace, prepared SHA) are in it as well.
    for (const patch of [{ preparedHeadSha: "b".repeat(40) }, { workspacePath: `${WORKSPACE}-other` }, { issue: { iid: 2 } },
      { project: { id: 2, pathWithNamespace: "group/other" } }]) {
      expect(canonical(workspaceIdentityInput({ config: CONFIG, operation: commit("x", patch) })), JSON.stringify(patch))
        .not.toBe(canonical(workspaceIdentityInput({ config: CONFIG, operation: commit("x") })));
    }
  });

  it("resumes the authorized rebase publication through the same execution after token rotation", async () => {
    const { context } = harness("rebase-publishVerifiedRebase");
    const targetSha = "b".repeat(40);
    const candidateSha = "c".repeat(40);
    const targetProject = { id: 2, pathWithNamespace: "group/target" };
    const sourceBranch = "topic";
    const targetBranch = "main";
    const publication = { workspacePath: WORKSPACE, sourceProject: PROJECT, targetProject, sourceBranch, targetBranch,
      sourceSha: HEAD, targetSha, candidateSha, candidateTree: "d".repeat(40), generation: 1 };
    const task = { ...await context.store.getTask(), trigger: "CI_REBASE", project: targetProject, issue: undefined, generation: 1,
      mergeRequest: { iid: 1, sourceProject: PROJECT, targetProject, sourceBranch, targetBranch },
      payload: { ciRebase: { targetHeadSha: targetSha, targetProjectId: targetProject.id }, axRebasePublication: publication } } as Task;
    context.store.getTask.mockResolvedValue(task);
    const operation = (token: string, sha = candidateSha): AxWorkspaceOperation => ({
      kind: "publishVerifiedRebase",
      input: { workspacePath: WORKSPACE, sourceProject: PROJECT, targetProject, sourceBranch, targetBranch,
        sourceSha: HEAD, targetSha, candidateSha: sha, candidateTree: publication.candidateTree, auth: { token, username: "oauth2" } },
    });
    await expect(operateTaskAxWorkspace(context, operation("first", "e".repeat(40))))
      .rejects.toThrow("requires the frozen Task publication intent");
    expect(remote.prepareOperation).not.toHaveBeenCalled();
    remote.readResult.mockResolvedValue({ kind: "publishVerifiedRebase", value: { headSha: candidateSha, alreadyPublished: false } });
    await operateTaskAxWorkspace(context, operation("first"));
    const execution = await remote.prepareOperation.mock.results[0]!.value as AxExecution;
    context.store.getTask.mockResolvedValue({ ...task, runnerExecution: {
      backend: "ax", revision: 3, phase: "exited", exitCode: 0, offsets: { stdout: 0, stderr: 0 }, execution,
    } });
    await operateTaskAxWorkspace(context, operation("rotated"));
    expect(remote.prepareOperation).toHaveBeenCalledOnce();
    expect(remote.run.mock.calls[1]![0].execution).toEqual(execution);
  });

  it("returns every other stage's input itself, so its execution id is unchanged", () => {
    const others: Array<Parameters<typeof workspaceIdentityInput>[0]> = [
      { config: CONFIG, operation: commit(undefined) },
      { config: CONFIG, operation: { kind: "changes", workspacePath: WORKSPACE, preparedHeadSha: HEAD } },
      { config: CONFIG, operation: { kind: "discardIssue", workspacePath: WORKSPACE } },
      { config: CONFIG, project: PROJECT, source: { kind: "issue", issue: { iid: 1 }, ownerId: "task-1" } },
    ];
    for (const input of others) expect(workspaceIdentityInput(input)).toBe(input);
  });

  it("derives a non-push operation's execution id exactly as before: the hash of the whole canonical input", async () => {
    const { context } = harness("query");
    const operation: AxWorkspaceOperation = { kind: "changes", workspacePath: WORKSPACE, preparedHeadSha: HEAD };
    remote.readResult.mockResolvedValue({ kind: "changes", value: {} });
    await operateTaskAxWorkspace(context, operation);
    const [, , executionId] = remote.prepareOperation.mock.calls[0]!;
    expect(executionId).toBe(`${prefix("task-1", "query")}${sha256(canonical({ config: CONFIG, operation }))}`);
  });

  it("derives the push's execution id from the input without the token (an in-flight push at release time sees one change)", async () => {
    const { context } = harness();
    const operation = commit("token");
    await operateTaskAxWorkspace(context, operation);
    const [, , executionId] = remote.prepareOperation.mock.calls[0]!;
    const withoutToken = commit(undefined, { auth: { username: "oauth2" } as never });
    expect(executionId).toBe(`${prefix("task-1", STAGE)}${sha256(canonical({ config: CONFIG, operation: withoutToken }))}`);
    expect(executionId).not.toBe(`${prefix("task-1", STAGE)}${sha256(canonical({ config: CONFIG, operation }))}`);
  });
});
