import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import type { VisualRules } from "../apps/server/src/review-visual-verification.ts";
import { pinVisualReview } from "../apps/server/src/runtime/substrate/visual-review.ts";
import { processClaimRoute, type TaskStore } from "../apps/server/src/store.ts";

const sha = "a".repeat(40);
const base = { id: "review", project: { id: 3, pathWithNamespace: "team/repo" }, headSha: sha,
  agent: "codex", trigger: "SLASH_REVIEW", mergeRequest: { iid: 42 }, payload: { runnerSubstrateReview: true } } as Task;
const signal = new AbortController().signal;

function fixture(overrides: Partial<VisualRules>, enabled = true, task = base) {
  const rules = { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [], ...overrides };
  const data: Record<string, unknown> = {};
  const store = {
    getSystemSettings: async () => ({ reviewVisualVerification: enabled, reviewVisualRules: rules }),
    getProjectSettings: async () => ({ reviewVisualVerification: null, projectPrompt: "visual" }),
    listGroupSettings: async () => [],
    addLog: vi.fn(async () => undefined),
    setTaskPayloadKeyIfStatus: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      data[key] = value;
      return { ...task, payload: { ...data } };
    }),
  };
  const details = { iid: 42, source_project_id: 3, target_project_id: 3, state: "opened", sha,
    title: "View layout", description: "Visual changes", labels: ["ui"] };
  const gitlab = {
    getIssue: vi.fn(async () => ({ iid: 9, project_id: 3, confidential: false, state: "opened", labels: ["UI"] })),
    getMergeRequest: vi.fn(async () => details),
    listMergeRequestClosesIssuesPage: vi.fn(async () => ({ truncated: false, items: [
      { iid: 9, project_id: 4, confidential: false, labels: ["foreign"] },
      { iid: 10, project_id: 3, confidential: true, labels: ["private"] },
      { iid: 11, project_id: 3, confidential: false, labels: ["approved"] },
    ] })),
  };
  const run = (available = true, target = task) => pinVisualReview(target, "owner", store as unknown as TaskStore, gitlab,
    probe => available && (probe.payload as typeof data).substrateVisualVerification === "enabled", signal);
  return { run, gitlab, details, data, store };
}

describe("native visual verification", () => {
  it("keeps --no-integration off even for all MRs and omits browser guidance", async () => {
    const f = fixture({ all: true }, true, { ...base,
      command: { kind: "review", scope: "diff", integration: false } } as Task);
    expect((await f.run()).warning).toBeUndefined();
    expect(f.data).toEqual({ substrateVisualVerification: "off" });
    expect(f.gitlab.getMergeRequest).not.toHaveBeenCalled();
  });
  it("does not read metadata while off or for empty rules, and ignores project prompts and webhook labels", async () => {
    for (const enabled of [false, true]) {
      const f = fixture(enabled ? { promptKeywords: ["visual"] } : { mrLabels: ["ui"] }, enabled);
      expect((await f.run()).warning).toBeUndefined();
      expect(f.data.substrateVisualVerification).toBe(enabled ? "unmatched" : "off");
      expect(f.gitlab.getMergeRequest).not.toHaveBeenCalled();
      expect(f.gitlab.listMergeRequestClosesIssuesPage).not.toHaveBeenCalled();
    }
    const { payload } = processClaimRoute({ substrateReview: true } as Parameters<typeof processClaimRoute>[0],
      { status: "PENDING" }, { substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "all" })!;
    expect(payload).toEqual({ runnerSubstrateReview: true });
  });
  it("matches an explicit user instruction, reports unavailable and does not change the pin on resume", async () => {
    const f = fixture({ promptKeywords: ["visual"] }, true, { ...base,
      command: { kind: "review", scope: "diff", instruction: "Check VISUAL alignment" } } as Task);
    const saved = await f.run(false);
    expect(f.data).toEqual({ substrateVisualVerification: "unavailable", substrateVisualVerificationTrigger: "promptKeywords" });
    expect(f.store.addLog).toHaveBeenCalledOnce();
    expect((await f.run(true, saved.task)).task).toEqual(saved.task);
    expect(f.gitlab.getMergeRequest).not.toHaveBeenCalled();
  });
  it("requires fresh scoped GitLab metadata and ignores confidential and cross-project issues", async () => {
    for (const rules of [{ mrKeywords: ["layout"] }, { mrKeywords: ["visual"] }, { mrLabels: ["UI"] }, { issueLabels: ["approved"] }]) {
      const f = fixture(rules);
      await f.run();
      expect(f.data).toMatchObject({ substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: Object.keys(rules)[0] });
    }
    const hidden = fixture({ issueLabels: ["foreign", "private"] });
    await hidden.run();
    expect(hidden.data.substrateVisualVerification).toBe("unmatched");
    const inaccessible = fixture({ mrLabels: ["ui"] });
    inaccessible.gitlab.getMergeRequest.mockRejectedValue(new Error("403"));
    await inaccessible.run();
    expect(inaccessible.data.substrateVisualVerification).toBe("settings-error");
    const changed = fixture({ mrLabels: ["ui"] });
    changed.details.sha = "b".repeat(40);
    await changed.run();
    expect(changed.data.substrateVisualVerification).toBe("settings-error");
  });
  it("stops on the first matching page and reports incomplete lookups as unknown", async () => {
    const next = { items: [], truncated: true };
    const f = fixture({ issueLabels: ["approved"] });
    f.gitlab.listMergeRequestClosesIssuesPage.mockResolvedValueOnce(next);
    await f.run();
    expect(f.gitlab.listMergeRequestClosesIssuesPage).toHaveBeenCalledTimes(2);
    expect(f.gitlab.listMergeRequestClosesIssuesPage).toHaveBeenLastCalledWith(3, 42, 2, expect.any(AbortSignal));
    expect(f.data.substrateVisualVerification).toBe("enabled");
    for (const denied of [true, false]) {
      const incomplete = fixture({ issueLabels: ["approved"] });
      const pages = incomplete.gitlab.listMergeRequestClosesIssuesPage.mockResolvedValueOnce(next);
      if (denied) pages.mockRejectedValue(new Error("403"));
      else pages.mockResolvedValue(next);
      await incomplete.run();
      expect(pages).toHaveBeenCalledTimes(denied ? 2 : 10);
      expect(incomplete.data).toEqual({ substrateVisualVerification: "settings-error" });
    }
  });
  it("only checks fresh scoped Issue labels for direct implementations", async () => {
    const task = { ...base, trigger: "ISSUE_PLANNED_IMPLEMENTATION", mergeRequest: undefined,
      issue: { iid: 9, title: "visual", labels: ["webhook"] } } as Task;
    const mr = { all: true, mrKeywords: ["visual"], mrLabels: ["UI"], promptKeywords: ["visual"] };
    const ordinary = fixture(mr, true, task);
    await ordinary.run();
    expect(ordinary.data).toEqual({ substrateVisualVerification: "unmatched" });
    expect(ordinary.gitlab.getIssue).not.toHaveBeenCalled();
    const rules = { ...mr, issueLabels: ["ui"] };
    const matched = fixture(rules, true, task);
    await matched.run();
    expect(matched.gitlab.getMergeRequest).not.toHaveBeenCalled();
    expect(matched.data).toEqual({ substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels" });
    const disabled = fixture(rules, false, task);
    await disabled.run();
    expect(disabled.gitlab.getIssue).not.toHaveBeenCalled();
    const stale = fixture({ issueLabels: ["webhook"] }, true, task);
    await stale.run();
    expect(stale.data.substrateVisualVerification).toBe("unmatched");
    for (const invalid of [{ iid: 8 }, { project_id: 5 }, { confidential: true }, { state: "closed" }, null]) {
      const f = fixture(rules, true, task);
      if (invalid) f.gitlab.getIssue.mockResolvedValue({ ...await f.gitlab.getIssue(), ...invalid });
      else f.gitlab.getIssue.mockRejectedValue(new Error("403"));
      await f.run();
      expect(f.data).toEqual({ substrateVisualVerification: "settings-error" });
    }
  });
  it("keeps independent approved Issue recording outside the all-MR rule", async () => {
    const f = fixture({ all: true });
    await f.run(true, { ...base, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", mergeRequest: undefined });
    expect(f.data).toEqual({});
    await f.run();
    expect(f.data.substrateVisualVerificationTrigger).toBe("all");
    expect(f.gitlab.getMergeRequest).not.toHaveBeenCalled();
  });
});
