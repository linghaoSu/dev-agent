// consolidation-plan-2026-11「1.2 的 MR 拆分」P3-3: the profile's prompt context (rules, upstream impact block, upstream
// notices) moves from worker direct calls into the profile's PromptContextProvider, summed up by the composition root
// and handed to the worker through the review context port. Pins: the same contributions and order, the payload and
// usage the rules leave, the same log lines, and that the production assembly hands the port over to the worker.
import { readFile } from "node:fs/promises";

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import { moduleReviewContext, moduleReviewPromptContext } from "../apps/server/src/modules/index.ts";
import { taskProfilePayload } from "../apps/server/src/modules/project-profile/inject.ts";
import { profilePromptContextProvider } from "../apps/server/src/modules/project-profile/prompt-context.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { settingsReadPort } from "../apps/server/src/settings/read-port.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { Task } from "../packages/shared/src/index.ts";

// The platform's settings read port is what the rules block reads its budget, rule cap and cite footer through (X3).
const portsFor = (store: InMemoryStore) => ({ settings: settingsReadPort({ store }) }) as unknown as ModulePorts;
const scope = { scopeKind: "project" as const, scopeRef: "123" };

async function seeded() {
  const store = new InMemoryStore();
  await store.createProfileRule(scope, {
    title: "金额用 Decimal", body: "接口层金额用 string", category: "correctness", strength: "must",
    pathGlobs: ["src/api/**"], languages: [], triggers: ["review"], examples: {}, pinned: false, status: "active", origin: "manual",
  });
  const task = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 45, title: "feat", sourceBranch: "feature", targetBranch: "main" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: "h".repeat(40),
  });
  return { store, task };
}

const request = (task: Task) => ({ task, mergeRequest: { projectId: task.project.id, iid: task.mergeRequest!.iid, headSha: task.headSha ?? "" } });
const diffs = () => ({ listMergeRequestDiffs: vi.fn(async () => ({ items: [{ old_path: "src/api/invoice.ts", new_path: "src/api/invoice.ts" }], truncated: false })) });

describe("the profile's prompt context (P3-3)", () => {
  it("gives the rules block with its injection record, and leaves the payload and the usage the worker left", async () => {
    const { store, task } = await seeded();
    const gitlab = diffs();
    const provider = profilePromptContextProvider({ store, config: {}, gitlab: () => gitlab });

    const contributions = await provider.promptContext(request(task), portsFor(store));

    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({ slot: "conventions", citeFooter: true, compositionRecord: { key: "profile" } });
    expect(contributions[0]!.text).toContain("[P-1][MUST][src/api/**] 金额用 Decimal");
    expect(contributions[0]!.compositionRecord!.value).toMatchObject({ injected: [{ seq: 1, version: 1 }], omitted: [] });
    expect(taskProfilePayload((await store.getTask(task.id))?.payload)).toEqual({ seqs: [1], citeFooter: true });
    const [rule] = await store.listProfileRules(scope);
    expect(rule).toMatchObject({ injectCount: 1 });
    expect((await store.getLogs(task.id)).map((log) => log.message)).toEqual(expect.arrayContaining([expect.stringContaining("项目画像：注入 P-1")]));
  });

  it("says the same as before when it has no GitLab client, and gives nothing", async () => {
    const { store, task } = await seeded();
    const provider = profilePromptContextProvider({ store, config: {}, gitlab: () => undefined });
    expect(await provider.promptContext(request(task), portsFor(store))).toEqual([]);
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("项目画像：读不到 MR 的改动文件（未配置 GitLab 客户端），本次不注入");
  });

  it("puts the upstream impact block after the rules, for review triggers only, and logs a failed detection the same way", async () => {
    const { store, task } = await seeded();
    const set = { items: [], impact: {} };
    const exportImpact = vi.fn(async () => set as never);
    const provider = profilePromptContextProvider({ store, config: {}, gitlab: diffs, exportImpact });
    const contributions = await provider.promptContext(request(task), portsFor(store));
    // An empty change set renders no block (renderUpstreamImpactBlock), as before; the detection still ran once.
    expect(exportImpact).toHaveBeenCalledTimes(1);
    expect(contributions.map((contribution) => contribution.slot)).toEqual(["conventions"]);

    const failing = profilePromptContextProvider({ store, config: {}, gitlab: diffs, exportImpact: vi.fn(async () => { throw new Error("boom"); }) });
    await failing.promptContext(request(task), portsFor(store));
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("上游影响：检测失败，本次不注入：boom");

    const fix = await store.createTask({
      trigger: "SLASH_FIX",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, title: "feat", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "note" },
      headSha: "h".repeat(40),
    });
    const detect = vi.fn();
    await profilePromptContextProvider({ store, config: {}, gitlab: diffs, exportImpact: detect }).promptContext(request(fix), portsFor(store));
    expect(detect).not.toHaveBeenCalled();
  });
});

describe("the composition root's prompt context (P3-3)", () => {
  it("sums the providers up and keeps a throwing one from failing the run", async () => {
    const { store, task } = await seeded();
    const gitlab = diffs();
    const promptContext = moduleReviewPromptContext(
      { store, config: loadConfig({}), gitlab: () => gitlab, log: () => undefined },
      // No rate-limited bot client: the API change detection fails inside the provider and is only logged.
      createModulePorts({ store, config: loadConfig({}), userAuth: { projectAccessLevel: async () => "unavailable" } as never,
        enqueue: async () => undefined, log: () => undefined }),
    );
    const contributions = await promptContext(request(task));
    expect(contributions.map((contribution) => contribution.slot)).toEqual(["conventions"]);
    expect((await store.getLogs(task.id)).map((log) => log.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^上游影响：检测失败，本次不注入：/)]));
  });

  it("is part of the review context the composition root gives the worker", () => {
    const store = new InMemoryStore();
    const context = moduleReviewContext(
      { store, config: loadConfig({}), gitlab: () => undefined, log: () => undefined },
      createModulePorts({ store, config: loadConfig({}), userAuth: { projectAccessLevel: async () => "unavailable" } as never,
        enqueue: async () => undefined, log: () => undefined }),
    );
    expect(typeof context.promptContext).toBe("function");
    expect(typeof context.interfaceChangeImpact?.impactFor).toBe("function");
  });

  it("is handed to the worker by index.ts with the worker's GitLab client, and the worker no longer takes the detection", async () => {
    const text = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: Record<string, string[]> = {};
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        (calls[node.expression.text] ??= []).push(node.arguments[0]?.getText(source) ?? "");
      }
      node.forEachChild(visit);
    };
    visit(source);
    expect(calls.moduleReviewContext).toHaveLength(1);
    expect(calls.moduleReviewContext![0]).toContain("gitlab: () => gitlabClient");
    expect(calls.createWorkerForQueue).toHaveLength(1);
    expect(calls.createWorkerForQueue![0]).toMatch(/\breviewContext\b/);
    expect(calls.createWorkerForQueue![0]).not.toContain("exportImpact");
  });
});
