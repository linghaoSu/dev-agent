/**
 * docs/design/project-profile-design.md §4: the `project-profile` block a
 * task's prompt carries. Rules come from the store only (§4.2.1) — never
 * from a file on the MR branch, so the MR under review cannot rewrite them.
 * The MR's changed paths only decide which rules apply.
 */
import {
  profileTriggerOf,
  renderProfileBlock,
  selectProfileRules,
  type ProfileInjectionRecord,
  type Task,
} from "@ci-agent/shared";
import type { GitLabMergeRequestDiff } from "@ci-agent/gitlab";

import { projectProfileScope } from "../../project-profile.ts";
import type { SettingsReadPort } from "../../ports/settings-retention.ts";
import type { ProjectProfileStore } from "../../store.ts";

/** Diff pages read for the paths: 100 files a page. */
const PROFILE_PATHS_MAX_PAGES = 10;

/** What the worker passes to the prompt and remembers for the report. */
export interface TaskProfileInjection {
  text: string;
  record: ProfileInjectionRecord;
  citeFooter: boolean;
}

/**
 * The payload key, its shape and the citation check moved to the kernel's review-citations.ts (1.2 P3-2): the reporter
 * checks citations without importing this module. Re-exported for the module's callers.
 */
export { citedSeqs, PROJECT_PROFILE_PAYLOAD_KEY, taskProfilePayload, type TaskProfilePayload } from "../../review-citations.ts";

export async function projectProfileForTask(
  deps: {
    store: Pick<ProjectProfileStore, "listProfileRules">;
    /** The platform's settings read port (ModulePorts.settings, X3): the budget, rule cap and cite footer of the project. */
    settings: Pick<SettingsReadPort, "effective">;
    listMergeRequestDiffs?: (
      projectId: number | string,
      mergeRequestIid: number,
      options?: { maxPages?: number },
    ) => Promise<{ items: GitLabMergeRequestDiff[]; truncated: boolean }>;
    log?: (message: string) => void | Promise<void>;
  },
  task: Pick<Task, "trigger" | "project" | "mergeRequest">,
): Promise<TaskProfileInjection | undefined> {
  const trigger = profileTriggerOf(task.trigger);
  if (!trigger || !task.mergeRequest) return undefined;
  const scope = projectProfileScope(task.project.id);
  const rules = await deps.store.listProfileRules(scope);
  // No candidate rule for this kind of task: nothing to match, no diff to read.
  if (!rules.some((rule) => rule.status === "active" && rule.triggers.includes(trigger))) return undefined;
  if (!deps.listMergeRequestDiffs) {
    await deps.log?.("项目画像：读不到 MR 的改动文件（未配置 GitLab 客户端），本次不注入");
    return undefined;
  }
  let paths: string[];
  try {
    const diffs = await deps.listMergeRequestDiffs(task.project.id, task.mergeRequest.iid, { maxPages: PROFILE_PATHS_MAX_PAGES });
    // A deleted file is still part of the change, so its old path counts.
    paths = [...new Set(diffs.items.map((item) => (item.deleted_file ? item.old_path : item.new_path)).filter(Boolean))];
  } catch (error) {
    await deps.log?.(`项目画像：读取 MR 改动文件失败，本次不注入：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  // The project's effective values through the settings read port (X3), the same values the stored row held.
  const at = { scope: "project" as const, ref: String(task.project.id) };
  const [injectTokenBudget, injectMaxRules, citeFooter] = await Promise.all([
    deps.settings.effective<number>("profile.injectTokenBudget", at),
    deps.settings.effective<number>("profile.injectMaxRules", at),
    deps.settings.effective<boolean>("profile.citeFooter", at),
  ]);
  const settings = { injectTokenBudget: injectTokenBudget.value, injectMaxRules: injectMaxRules.value, citeFooter: citeFooter.value };
  const selection = selectProfileRules({
    rules,
    paths,
    trigger,
    budget: settings.injectTokenBudget,
    maxRules: settings.injectMaxRules,
  });
  if (selection.selected.length === 0) {
    await deps.log?.(`项目画像：${paths.length} 个改动文件没有命中生效规则，本次不注入`);
    return undefined;
  }
  const record: ProfileInjectionRecord = {
    injected: selection.selected.map((item) => ({ seq: item.rule.seq, id: item.rule.id, version: item.rule.version })),
    omitted: selection.omitted.map((item) => ({ seq: item.rule.seq, reason: item.reason })),
    usedTokens: selection.usedTokens,
  };
  await deps.log?.(
    `项目画像：注入 ${record.injected.map((item) => `P-${item.seq}`).join("、")}（约 ${selection.usedTokens} / ${settings.injectTokenBudget} token）`
      + (record.omitted.length > 0 ? `；预算或条数所限截掉 ${record.omitted.map((item) => `P-${item.seq}`).join("、")}` : ""),
  );
  return { text: renderProfileBlock(selection), record, citeFooter: settings.citeFooter };
}
