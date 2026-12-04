/**
 * 画像的提示词片段（ports/review-context.ts 的 PromptContextProvider；consolidation-plan-2026-11「1.2 的 MR 拆分」P3-3）。
 * 原来是 worker 在运行准备阶段直调的三件事，逐行搬来，日志原文不变：
 * - 画像规则（project-profile-design §4，原 worker.ts 的 projectProfileFor）：按 MR 改动的文件选规则，记到任务 payload
 *   （写回时据此核对引用），记注入次数，再把注入记录交给平台挂到提示词组成记录上；
 * - 上游影响块（project-profile-design §2.5.4–§2.5.5，原 upstreamImpactFor）：评审类触发在 `PROFILE_EXPORT_DIFF_WAIT_MS`
 *   内等接口变化检测，超时或出错只写日志、不注入；
 * - 上游须知（project-profile-design §2.5.10，原 upstreamNoticeFor）：本 MR 触及或升级过的已发布上游须知，按 token 预算选。
 * 三者按原来的顺序串行算，各自出错只写日志、不影响任务。worker 每次运行调一次（重试的尝试沿用同一份）。
 */
import { profileTriggerOf, type ExportChangeSetRecord, type ProfileInjectionRecord, type Task, type TriggerType } from "@ci-agent/shared";
import type { GitLabMergeRequestDiff } from "@ci-agent/gitlab";

import type { AppConfig } from "../../config.ts";
import { settingsOf } from "../../module-port-access.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { PromptContextProvider, PromptContribution } from "../../ports/review-context.ts";
import { projectProfileScope } from "../../project-profile.ts";
import type { TaskStore } from "../../store.ts";
import { renderUpstreamImpactBlock } from "./export-impact.ts";
import { PROJECT_PROFILE_PAYLOAD_KEY, projectProfileForTask } from "./inject.ts";
import { DEFAULT_NOTICE_TOKEN_BUDGET, selectUpstreamNotices, upstreamNoticeCandidates } from "./upstream-notice.ts";

/** The diff reads the profile needs; the worker's GitLab client was handed these (the bot's, in production). */
export interface ProfilePromptGitLab {
  listMergeRequestDiffs?(
    projectId: number | string,
    mergeRequestIid: number,
    options?: { maxPages?: number },
  ): Promise<{ items: GitLabMergeRequestDiff[]; truncated: boolean }>;
}

export interface ProfilePromptContextDeps {
  store: TaskStore;
  config: Pick<AppConfig, "profileNoticeTokenBudget">;
  /** The GitLab client the worker used for these reads; read at call time. Absent = the same "no client" paths as before. */
  gitlab: () => ProfilePromptGitLab | undefined;
  /** project-profile-design §2.5.4: the review task's API change set; absent = no `upstream-impact` (as the worker's preparation). */
  exportImpact?: (task: Task) => Promise<ExportChangeSetRecord | undefined>;
}

/**
 * project-profile-design §2.5.4: review tasks get the API change detection (fix / plan tasks do not), and their summary the
 * upstream impact line (writeback-hooks.ts reads the same list; one list since P3-3).
 */
export const UPSTREAM_IMPACT_TRIGGERS: ReadonlySet<TriggerType> = new Set<TriggerType>(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW", "MR_REVIEW_VIEW"]);

/** project-profile-design §2.5.4 `PROFILE_EXPORT_DIFF_WAIT_MS`: how long a review waits for the detection. */
const PROFILE_EXPORT_DIFF_WAIT_MS = 120_000;

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function profilePromptContextProvider(deps: ProfilePromptContextDeps): PromptContextProvider {
  const { store } = deps;
  const logFor = (task: Task) => (message: string) => store.addLog(task.id, "system", message).then(() => undefined, () => undefined);

  /**
   * project-profile-design §4: the project's profile rules for this task, if
   * any apply. Counted as injected and remembered on the payload so the
   * report can check citations against them. Never fails the task.
   */
  async function projectProfileFor(task: Task, ports: ModulePorts) {
    const log = logFor(task);
    try {
      const client = deps.gitlab();
      const injection = await projectProfileForTask({
        store,
        // The project's inject budget, rule cap and cite footer through the platform's settings read port (X3).
        settings: settingsOf(ports),
        ...(client?.listMergeRequestDiffs ? { listMergeRequestDiffs: (projectId, iid, options) => client.listMergeRequestDiffs!(projectId, iid, options) } : {}),
        log,
      }, task);
      if (!injection) return undefined;
      const seqs = injection.record.injected.map((item) => item.seq);
      const current = (await store.getTask(task.id))?.payload ?? task.payload;
      const base = current && typeof current === "object" && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
      await store.updateTask(task.id, { payload: { ...base, [PROJECT_PROFILE_PAYLOAD_KEY]: { seqs, citeFooter: injection.citeFooter } } });
      await store.recordProfileRuleUsage(projectProfileScope(task.project.id), { injectedSeqs: seqs, at: new Date().toISOString() })
        .catch((error: unknown) => log(`项目画像：记录注入次数失败：${messageFromError(error)}`));
      return injection;
    } catch (error) {
      await log(`项目画像：准备失败，本次不注入：${messageFromError(error)}`);
      return undefined;
    }
  }

  /**
   * project-profile-design §2.5.4–§2.5.5: the `upstream-impact` text of a
   * review task, within `PROFILE_EXPORT_DIFF_WAIT_MS`; a slow or failed
   * detection skips the block and never fails the review.
   */
  async function upstreamImpactFor(task: Task): Promise<string | undefined> {
    const detect = deps.exportImpact;
    if (!detect || !UPSTREAM_IMPACT_TRIGGERS.has(task.trigger)) return undefined;
    const log = logFor(task);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), PROFILE_EXPORT_DIFF_WAIT_MS);
      timer.unref?.();
    });
    try {
      const set = await Promise.race([detect(task), timeout]);
      if (set === "timeout") {
        await log("上游影响：接口变化检测未在时限内完成，本次不注入");
        return undefined;
      }
      return set ? renderUpstreamImpactBlock(set) : undefined;
    } catch (error) {
      await log(`上游影响：检测失败，本次不注入：${messageFromError(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * project-profile-design §2.5.10: published upstream change notices this
   * MR touches or upgrades past, within the 800-token budget. Never fails the task.
   */
  async function upstreamNoticeFor(task: Task): Promise<string | undefined> {
    if (!task.mergeRequest || !profileTriggerOf(task.trigger)) return undefined;
    const client = deps.gitlab();
    if (!client?.listMergeRequestDiffs) return undefined;
    const log = logFor(task);
    try {
      if ((await store.listProjectDependencies({ consumerProjectId: task.project.id })).length === 0) return undefined;
      const diffs = await client.listMergeRequestDiffs(task.project.id, task.mergeRequest.iid, { maxPages: 10 });
      const candidates = await upstreamNoticeCandidates(store, { projectId: task.project.id, diffs: diffs.items, now: new Date() });
      const selection = selectUpstreamNotices(candidates, deps.config.profileNoticeTokenBudget ?? DEFAULT_NOTICE_TOKEN_BUDGET);
      if (!selection) return undefined;
      await log(`上游须知：注入 ${selection.injected.length} 条（按文本匹配触及或依赖升级）${selection.omitted.length ? `，超出预算未注入 ${selection.omitted.join("、")}` : ""}`);
      return selection.text;
    } catch (error) {
      await log(`上游须知：准备失败，本次不注入：${messageFromError(error)}`);
      return undefined;
    }
  }

  return {
    async promptContext({ task }, ports) {
      // The order the worker had: rules, then the upstream impact block, then the upstream notices.
      const profile = await projectProfileFor(task, ports);
      const upstreamImpact = await upstreamImpactFor(task);
      const upstreamNotice = await upstreamNoticeFor(task);
      const contributions: PromptContribution[] = [];
      if (profile) {
        contributions.push({
          slot: "conventions",
          text: profile.text,
          citeFooter: profile.citeFooter,
          compositionRecord: { key: "profile", value: profile.record satisfies ProfileInjectionRecord },
        });
      }
      if (upstreamImpact) contributions.push({ slot: "upstreamImpact", text: upstreamImpact });
      if (upstreamNotice) contributions.push({ slot: "upstreamNotice", text: upstreamNotice });
      return contributions;
    },
  };
}
