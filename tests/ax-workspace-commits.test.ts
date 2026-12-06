// Phase 2 2.3-3: the server side of the AX workspace source "commits". No module is mocked; the guest is a stand-in
// whose every method is a spy, to show a refused source never reaches it.
import { describe, expect, it, vi } from "vitest";

import type { RunnerExecutionCheckpoint, Task } from "../packages/shared/src/index.ts";
import { canStopUnconfirmedAxExecution, sameAxExecution, withAxCheckpointGuest,
  type WithAxProjectPreparerGuest } from "../apps/server/src/runtime/ax/execution/checkpoint.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { AX_COMMITS_MAX, assertAxCommitsSource, axCommitsWorkspaceSource } from "../apps/server/src/runtime/ax/workspace/ax-workspace-commits.ts";
import {
  prepareAxProjectReferenceSeedExecution, prepareAxWorkspaceExecution, readAxProjectReferenceSeedReceipt,
} from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";

const head = "a".repeat(40), base = "b".repeat(40), start = "c".repeat(40);
const mergeRequest = { iid: 7, title: "t", sourceBranch: "feature", targetBranch: "main" };
const project = { id: 1, pathWithNamespace: "group/project" };
const task = { id: "view-task", project, mergeRequest, headSha: head } as unknown as Task;

describe("axCommitsWorkspaceSource", () => {
  it("takes the head from the task record, puts it first and drops repeats", () => {
    expect(axCommitsWorkspaceSource(task, [base, head, start, base])).toEqual({ kind: "commits", mergeRequest, ownerId: "view-task", shas: [head, base, start] });
  });

  it.each([
    { ...project, id: 2 },
    { ...project, pathWithNamespace: "group/other" },
  ])("refuses the task's pinned commit when the repository disagrees with %j", targetProject => {
    expect(() => axCommitsWorkspaceSource({ ...task, mergeRequest: { ...mergeRequest, targetProject } }, [base]))
      .toThrow("merge request target project does not match task project");
  });

  it.each([
    ["a task without a head", { ...task, headSha: undefined }, [base]],
    ["a task without a merge request", { ...task, mergeRequest: undefined }, [base]],
    ["a short SHA", task, [base.slice(0, 12)]],
    ["an upper-case SHA", task, [base.toUpperCase()]],
    // 16 distinct SHAs that are not the head, plus the head: 17 after removing repeats.
    ["too many SHAs", task, Array.from({ length: AX_COMMITS_MAX }, (_, index) => `${index.toString(16).padStart(2, "0")}${"d".repeat(38)}`)],
    ["an unsafe task id", { ...task, id: "../view" }, [base]],
  ] as const)("refuses %s", (_name, record, shas) => {
    expect(() => axCommitsWorkspaceSource(record as unknown as Task, shas)).toThrow("Invalid AX commits workspace source");
  });
});

describe("assertAxCommitsSource", () => {
  const source = { kind: "commits" as const, mergeRequest, ownerId: "view-task", shas: [head, base] };
  it("accepts the source for its pinned head", () => {
    expect(() => assertAxCommitsSource(source, head)).not.toThrow();
  });
  it.each([
    ["another pinned head", source, base],
    ["no pinned head", source, undefined],
    ["the head not first", { ...source, shas: [base, head] }, head],
    ["a repeated SHA", { ...source, shas: [head, head] }, head],
    ["no SHA", { ...source, shas: [] }, head],
  ] as const)("refuses %s", (_name, value, expected) => {
    expect(() => assertAxCommitsSource(value as never, expected)).toThrow("Invalid AX commits workspace source");
  });
});

describe("prepareAxWorkspaceExecution with a commits source", () => {
  it("refuses an invalid source before touching the sandbox", async () => {
    const guest = { startProcess: vi.fn(), followProcess: vi.fn(), writeFile: vi.fn(), readFile: vi.fn() };
    const input = { config: { gitlabUrl: "https://gitlab.example", gitlabToken: "token", defaultBranch: "main" },
      project: { id: 1, pathWithNamespace: "group/project" }, expectedHeadSha: head,
      source: { kind: "commits" as const, mergeRequest, ownerId: "view-task", shas: [base, head] } };
    await expect(prepareAxWorkspaceExecution(guest as never, { name: "sandbox", atespace: "ci-agent" }, "prepare", input as never))
      .rejects.toThrow("Invalid AX commits workspace source");
    for (const method of Object.values(guest)) expect(method).not.toHaveBeenCalled();
  });

  it("refuses a mismatched repository before touching the sandbox", async () => {
    const guest = { startProcess: vi.fn(), followProcess: vi.fn(), writeFile: vi.fn(), readFile: vi.fn() };
    const project = { id: 1, pathWithNamespace: "group/project" };
    const input = {
      config: { gitlabUrl: "https://gitlab.example", gitlabToken: "token", defaultBranch: "main" },
      project, expectedHeadSha: head,
      source: {
        kind: "commits" as const, mergeRequest: { ...mergeRequest, targetProject: { ...project, id: 2 } },
        ownerId: "view-task", shas: [head],
      },
    };
    await expect(prepareAxWorkspaceExecution(guest as never, { name: "sandbox", atespace: "ci-agent" }, "prepare", input))
      .rejects.toThrow("merge request target project does not match task project");
    for (const method of Object.values(guest)) expect(method).not.toHaveBeenCalled();
  });
});

it("rejects an invalid pinned project before making any Guest requests", async () => {
  const guest = { startProcess: vi.fn(), followProcess: vi.fn(), writeFile: vi.fn(), readFile: vi.fn() };
  const input = { config: { gitlabUrl: "https://gitlab.example", gitlabToken: "token", defaultBranch: "main" },
    project: { id: 1, pathWithNamespace: "group/../other" }, expectedHeadSha: head,
    source: { kind: "project" as const, ownerId: "profile-task" } };
  await expect(prepareAxWorkspaceExecution(guest as never, { name: "sandbox", atespace: "ci-agent" }, "prepare", input))
    .rejects.toThrow("Invalid AX project workspace source");
  for (const method of Object.values(guest)) expect(method).not.toHaveBeenCalled();
});


it("seeds a pinned reference with private stdin and accepts only its successful receipt", async () => {
  const input = {
    config: { gitlabUrl: "https://gitlab.example", gitlabToken: "synthetic-token", defaultBranch: "main" },
    project, expectedHeadSha: head, source: { kind: "project" as const, ownerId: "profile-task" },
    mountPath: "/references/project checkout", lockPath: "pnpm-lock.yaml",
  };
  const ref = { name: "preparer", atespace: "ci-agent" };
  const guest = {
    startProcess: vi.fn().mockResolvedValue({ processId: "init" }),
    followProcess: vi.fn().mockResolvedValue({ process: { exitCode: 0 } }),
    writeFile: vi.fn(),
    readFile: vi.fn(),
  };
  const execution = await prepareAxProjectReferenceSeedExecution(guest as never, ref, "seed", input);
  expect(execution.guestRole).toBe("project-reference-preparer");
  const { guestRole: _guestRole, ...legacyExecution } = execution;
  expect(sameAxExecution(execution, legacyExecution)).toBe(false);
  const checkpoint: RunnerExecutionCheckpoint = {
    backend: "ax", execution, revision: 1, phase: "unconfirmed", offsets: { stdout: 0, stderr: 0 },
  };
  expect(canStopUnconfirmedAxExecution(checkpoint)).toBe(true);
  expect(canStopUnconfirmedAxExecution({ ...checkpoint, execution: legacyExecution })).toBe(false);

  const defaultGuest = {} as AxGuestClient;
  const preparerGuest = guest as unknown as AxGuestClient;
  const visited = vi.fn(async (selectedGuest: AxGuestClient) => selectedGuest);
  const withPreparer: WithAxProjectPreparerGuest = (actor, operation) => {
    expect(actor).toEqual(ref);
    return operation(preparerGuest);
  };
  await expect(withAxCheckpointGuest(execution, defaultGuest, undefined, visited))
    .rejects.toThrow("AX project reference preparer routing is unavailable");
  expect(visited).not.toHaveBeenCalled();
  await expect(withAxCheckpointGuest(execution, defaultGuest, withPreparer, visited)).resolves.toBe(preparerGuest);
  await expect(withAxCheckpointGuest(legacyExecution, defaultGuest, withPreparer, visited)).resolves.toBe(defaultGuest);

  const workspaceReceiptPath = `${execution.directory}/workspace.json`;
  expect(guest.writeFile).toHaveBeenCalledTimes(2);
  const [[, promptPath, prompt], [, requestPath, request]] = guest.writeFile.mock.calls;
  expect(requestPath).toBe(execution.requestPath);
  expect(promptPath).toBe(requestPath.replace(/request\.json$/, "prompt.txt"));
  expect(JSON.parse(prompt)).toEqual({
    config: input.config, project, expectedHeadSha: head, source: input.source,
  });
  expect(request).not.toContain("synthetic-token");
  expect(JSON.parse(request)).toMatchObject({
    stdinFile: "prompt.txt",
    command: [
      "/bin/sh", "-c", 'exec node /opt/ci-agent/ax-workspace.mjs seed-project-reference "$1" "$2" > "$3"',
      "seed-project-reference", input.mountPath, input.lockPath, workspaceReceiptPath,
    ],
  });

  let exitCode = 0;
  const receipt = {
    version: 1, taskId: input.source.ownerId, projectId: project.id, projectPath: project.pathWithNamespace,
    headSha: head, lockPath: input.lockPath, lockSha256: "e".repeat(64),
  };
  guest.readFile.mockImplementation(async function* (_task, file: string) {
    if (file.endsWith("/result.json")) yield Buffer.from(JSON.stringify({
      version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode,
    }));
    if (file === workspaceReceiptPath) yield Buffer.from(JSON.stringify(receipt));
  });
  await expect(readAxProjectReferenceSeedReceipt(guest as never, execution, input))
    .resolves.toEqual({ lockSha256: receipt.lockSha256 });
  await expect(readAxProjectReferenceSeedReceipt(guest as never, execution, { ...input, expectedHeadSha: base }))
    .rejects.toThrow("AX project seed receipt does not match the requested reference");

  exitCode = 1;
  guest.readFile.mockClear();
  await expect(readAxProjectReferenceSeedReceipt(guest as never, execution, input))
    .rejects.toThrow("AX workspace preparation has not completed successfully");
  expect(guest.readFile.mock.calls.map(([, file]) => file)).not.toContain(workspaceReceiptPath);
});
