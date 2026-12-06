// Phase 2 2.3-3: the server side of the AX workspace source "commits". No module is mocked; the guest is a stand-in
// whose every method is a spy, to show a refused source never reaches it.
import { describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { AX_COMMITS_MAX, assertAxCommitsSource, axCommitsWorkspaceSource } from "../apps/server/src/runtime/ax/workspace/ax-workspace-commits.ts";
import { prepareAxWorkspaceExecution } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";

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
