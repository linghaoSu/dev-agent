// Phase 2 2.3-5b: the AX agent input writer on the server side, the shared checks, and the guard that it has no
// production caller until 2.3-5c. `operateTaskAxWorkspace` is replaced (vi.mock of ../apps/server/src/ax-task-workspace.ts,
// the module the writer imports as "./ax-task-workspace.ts"); the Guest and store are stand-ins whose calls are recorded.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";

const operate = vi.hoisted(() => vi.fn(async () => ({ kind: "installInputs", value: null })));
vi.mock("../apps/server/src/ax-task-workspace.ts", async (original) => ({ ...await original<object>(), operateTaskAxWorkspace: operate }));

const { axAgentInputWriter } = await import("../apps/server/src/ax-agent-input-writer.ts");
const { AX_INPUT_MAX_TOTAL_BYTES, assertAxInputSize, assertAxInstallInputs } = await import("../apps/server/src/ax-agent-inputs.ts");

const ROOT = "/workspace/.ci-agent-runtime";
const workspacePath = `${ROOT}/repositories/1-commits-view-task`;
afterEach(() => { operate.mockClear(); });

function writerFor(task: Partial<Task>, preparation = "ws-prepare-1", claim = "101:claim-1", beforeExecution?: () => void) {
  const writeFile = vi.fn(async () => undefined);
  const writer = axAgentInputWriter({ store: { getTask: async () => ({ id: "view-task", ...task }) as Task } as never,
    guest: { writeFile } as never, taskRef: { name: "sandbox", atespace: "ci-agent" }, taskId: "view-task", runOwner: "owner",
    config: {} as never, timeoutMs: 1000, redactor: {} as never } as never, preparation, claim, beforeExecution);
  return { writer, writeFile };
}
const view = { trigger: "MR_REVIEW_VIEW" as const, workspacePath };

describe("axAgentInputWriter", () => {
  it("asks beforeExecution before each installation's first remote step, and starts none when it refuses (!658 review ③)", async () => {
    const order: string[] = [];
    const allowed = writerFor(view, "ws-prepare-1", "101:claim-1", () => { order.push("before"); });
    allowed.writeFile.mockImplementation(async () => { order.push("write"); });
    await allowed.writer.writeFiles(".ci-agent/review-view", { "context.json": "{}\n" });
    expect(order).toEqual(["before", "write"]);
    expect(operate).toHaveBeenCalledOnce();
    operate.mockClear();

    const refused = writerFor(view, "ws-prepare-1", "101:claim-1", () => { throw new Error("AX worker shutdown"); });
    await expect(refused.writer.writeFiles(".ci-agent/review-view", { "context.json": "{}\n" })).rejects.toThrow("AX worker shutdown");
    expect(refused.writeFile).not.toHaveBeenCalled();
    expect(operate).not.toHaveBeenCalled();
  });

  it("stages every file through the Guest, then installs them under a stage named by its identity", async () => {
    const { writer, writeFile } = writerFor(view);
    await writer.writeFiles(".ci-agent/review-view", { "context.json": "{}\n", "diff-manifest.json": "[]\n" }, ["plan-manifest.json"]);
    const staging = (writeFile.mock.calls[0] as unknown[])[1] as string;
    expect(staging).toMatch(new RegExp(`^${ROOT}/state/\\.ci-agent/input-staging/[a-f0-9]{32}/context\\.json$`));
    const stagingDir = path.posix.dirname(staging);
    expect(writeFile.mock.calls.map((call) => (call as unknown[]).slice(1, 3))).toEqual([
      [`${stagingDir}/context.json`, "{}\n"], [`${stagingDir}/diff-manifest.json`, "[]\n"]]);
    expect(operate).toHaveBeenCalledOnce();
    const [context, operation] = operate.mock.calls[0] as unknown as [{ stage: string }, Record<string, unknown>];
    expect(operation).toEqual({ kind: "installInputs", workspacePath, directory: ".ci-agent/review-view", staging: stagingDir,
      files: ["context.json", "diff-manifest.json"], remove: ["plan-manifest.json"] });
    expect(context.stage).toBe(`inputs-${path.posix.basename(stagingDir).slice(0, 16)}`);
  });

  const stagesOf = () => operate.mock.calls.map((call) => (call as unknown as [{ stage: string }, { staging: string }]));
  const A = { "context.json": "{\"a\":1}\n" }, B = { "context.json": "{\"b\":1}\n" };

  it("installs A again after B within one claim (A initial, B group, A initial): every call is its own install", async () => {
    const { writer, writeFile } = writerFor(view);
    await writer.writeFiles(".ci-agent/review-view", A);
    await writer.writeFiles(".ci-agent/review-view", B, [], "group-g1");
    await writer.writeFiles(".ci-agent/review-view", A);
    const calls = stagesOf();
    expect(calls).toHaveLength(3);
    // Three distinct stages and staging directories: the third A is installed, not a replay of the first over B's state.
    expect(new Set(calls.map(([context]) => context.stage)).size).toBe(3);
    expect(new Set(calls.map(([, operation]) => operation.staging)).size).toBe(3);
    expect(writeFile).toHaveBeenCalledTimes(3);
  });

  it("installs A again when the task is claimed again, even with the same preparation (a replayed preparation)", async () => {
    const before = writerFor(view, "ws-prepare-1", "101:claim-1");
    await before.writer.writeFiles(".ci-agent/review-view", A);
    const after = writerFor(view, "ws-prepare-1", "202:claim-2");
    await after.writer.writeFiles(".ci-agent/review-view", A);
    const calls = stagesOf();
    expect(calls[1]![0].stage).not.toBe(calls[0]![0].stage);
    expect(calls[1]![1].staging).not.toBe(calls[0]![1].staging);
  });

  it("names the same call of the same claim, preparation and round identically (what a recovered install reuses)", async () => {
    await writerFor(view).writer.writeFiles(".ci-agent/review-view", A, [], "group-g2");
    await writerFor(view).writer.writeFiles(".ci-agent/review-view", A, [], "group-g2");
    const calls = stagesOf();
    expect(calls[1]![0].stage).toBe(calls[0]![0].stage);
  });

  it("installs again after the repository was prepared again (another preparation)", async () => {
    await writerFor(view, "ws-prepare-1").writer.writeFiles(".ci-agent/review-view", A);
    await writerFor(view, "ws-prepare-2").writer.writeFiles(".ci-agent/review-view", A);
    const calls = stagesOf();
    expect(calls[1]![0].stage).not.toBe(calls[0]![0].stage);
  });

  it("refuses an invalid preparation or claim identity when it is made", () => {
    expect(() => writerFor(view, "../prepare")).toThrow("Invalid AX workspace preparation identity");
    expect(() => writerFor(view, "")).toThrow("Invalid AX workspace preparation identity");
    expect(() => writerFor(view, "ws-prepare-1", "")).toThrow("Invalid AX task claim identity");
  });

  it.each([
    ["a task that is not a read-only snapshot task", { trigger: "SLASH_REVIEW" as const, workspacePath }, "AX agent inputs are installed only for a read-only snapshot task"],
    ["a task without a workspace", { trigger: "MR_REVIEW_VIEW" as const }, "An agent task without a workspace has nowhere to write its inputs"],
  ])("refuses %s before anything leaves the server", async (_name, task, message) => {
    const { writer, writeFile } = writerFor(task);
    await expect(writer.writeFiles(".ci-agent/review-view", { "context.json": "{}\n" })).rejects.toThrow(message);
    expect(writeFile).not.toHaveBeenCalled(); expect(operate).not.toHaveBeenCalled();
  });

  it.each([
    ["a name with a separator", ".ci-agent/review-view", { "sub/context.json": "{}\n" }],
    ["a directory leaving the workspace", "../escape", { "context.json": "{}\n" }],
    ["no file", ".ci-agent/review-view", {}],
  ])("refuses %s before anything leaves the server", async (_name, directory, files) => {
    const { writer, writeFile } = writerFor(view);
    await expect(writer.writeFiles(directory, files)).rejects.toThrow("Invalid AX agent input installation");
    expect(writeFile).not.toHaveBeenCalled(); expect(operate).not.toHaveBeenCalled();
  });

  it("refuses contents over the transfer budget before anything leaves the server", async () => {
    const { writer, writeFile } = writerFor(view);
    await expect(writer.writeFiles(".ci-agent/review-view", { "context.json": "x".repeat(AX_INPUT_MAX_TOTAL_BYTES + 1) }))
      .rejects.toThrow("AX agent inputs exceed the transfer budget");
    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe("assertAxInstallInputs / assertAxInputSize", () => {
  const staging = `${ROOT}/state/.ci-agent/input-staging/${"b".repeat(32)}`;
  const ok = { kind: "installInputs" as const, workspacePath, directory: ".ci-agent/review-view/groups/g2", staging, files: ["context.json"], remove: [] };
  it("accepts a nested plain directory and plain names", () => {
    expect(() => assertAxInstallInputs(ok, ROOT)).not.toThrow();
    expect(() => assertAxInputSize(AX_INPUT_MAX_TOTAL_BYTES)).not.toThrow();
  });
  it.each([
    ["an empty segment", { directory: ".ci-agent//review-view" }],
    ["a dot segment", { directory: ".ci-agent/./review-view" }],
    ["a staging id that is not 32 hex", { staging: `${ROOT}/state/.ci-agent/input-staging/x` }],
    ["a staging under another root", { staging: `/other/state/.ci-agent/input-staging/${"b".repeat(32)}` }],
    ["a repeated removal", { remove: ["a.json", "a.json"] }],
    ["too many removals", { remove: Array.from({ length: 33 }, (_, index) => `r${index}.json`) }],
  ])("refuses %s", (_name, patch) => {
    expect(() => assertAxInstallInputs({ ...ok, ...patch } as never, ROOT)).toThrow("Invalid AX agent input installation");
  });
  it("refuses a total size over the budget", () => {
    expect(() => assertAxInputSize(AX_INPUT_MAX_TOTAL_BYTES + 1)).toThrow("AX agent inputs exceed the transfer budget");
  });
});

describe("axAgentInputWriter's only production caller is the Worker's AX snapshot preparation (2.3-5c)", () => {
  it("is referenced in apps/server/src by its own file and worker.ts only", () => {
    const root = new URL("../apps/server/src/", import.meta.url).pathname;
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"));
    const callers = files.filter((file) => file !== "ax-agent-input-writer.ts" && readFileSync(path.join(root, file), "utf8").includes("axAgentInputWriter"));
    expect(callers).toEqual(["worker.ts"]);
  });
});
