/**
 * 画像在评审写回前后的钩子（ports/review-lifecycle.ts 的 beforeWriteback / afterWriteback；consolidation-plan-2026-11「1.2 的 MR 拆分」P3-1、P3-2）。
 * 原来是 worker 直调的三件事，搬到这里：
 * - 输出侧过滤（project-profile-design §2.2.8，原 worker.ts 的 profileOutputFilterBeforeWriteback）：剔除与已否决意见相似的下标，
 *   summary 附一行过滤说明；
 * - 上游影响行（project-profile-design §2.5.7，原 worker.ts 的 upstreamImpactLineFor）：本 head 的接口变更集影响下游时，summary 附一行；
 * - 写回后记引用次数（project-profile-design §4.4，原 worker.ts 的 recordProfileCitations，P3-2）。
 * 组合根把它注册在审查视图之后，所以拿得到审查视图给的入口链接与片段查询，与原来 worker 转交的相同。
 */
import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import type { ReviewBeforeWritebackEvent, ReviewLifecycleHooks } from "../../ports/review-lifecycle.ts";
import { taskConsoleUrl, type ReviewComment } from "../../reporter.ts";
import { projectProfileScope } from "../../project-profile.ts";
import type { TaskStore } from "../../store.ts";
import { upstreamImpactSummaryLine } from "./export-risk.ts";
import { UPSTREAM_IMPACT_TRIGGERS } from "./prompt-context.ts";
import { outputFilterResultOf, withOutputFilterResult, type ProfileOutputFilterService } from "./output-filter.ts";

export interface ProfileWritebackHookDeps {
  store: Pick<TaskStore, "getTask" | "updateTask" | "addLog" | "listExportChangeSets" | "recordProfileRuleUsage">;
  config: Pick<AppConfig, "publicBaseUrl">;
  /** 输出侧过滤服务；每次调用时取，没有时不过滤（与原来 worker 的 preparation.profileOutputFilter 缺省相同）。 */
  outputFilter: () => ProfileOutputFilterService | undefined;
}

/**
 * project-profile-design §2.2.10: the summary note says only how many
 * findings the output filter held back and where to look — never their text.
 * (Moved from reporter.ts, P3-1.)
 */
export function profileFilterSummaryLine(count: number, linkUrl: string): string {
  return `另有 ${count} 条意见因与本项目已否决的意见相似而未发布，[在控制台查看](${linkUrl})。`;
}


function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function profileWritebackHooks(deps: ProfileWritebackHookDeps): ReviewLifecycleHooks {
  const { store, config } = deps;

  /**
   * project-profile-design §2.2.8: which findings the output filter keeps off GitLab, decided before the writeback
   * window (embedding calls have their own time budget) and persisted on the payload first, so a report retry reuses
   * the decision instead of re-embedding. Never throws: any failure publishes everything.
   */
  async function filtered(
    task: Task,
    comments: readonly ReviewComment[],
    event: Pick<ReviewBeforeWritebackEvent, "entryLink" | "diffSnippet">,
  ): Promise<{ indexes: number[]; linkUrl: string } | undefined> {
    const service = deps.outputFilter();
    if (!service || !task.mergeRequest) return undefined;
    try {
      const current = (await store.getTask(task.id)) ?? task;
      let result = outputFilterResultOf(current.payload);
      if (!result) {
        if (!comments.length) return undefined;
        const outcome = await service.filterReview({ task: current, comments, ...(event.diffSnippet ? { diffSnippet: event.diffSnippet } : {}) });
        if (!outcome) return undefined;
        result = outcome.result;
        const latest = (await store.getTask(task.id)) ?? current;
        await store.updateTask(task.id, { payload: withOutputFilterResult(latest.payload, result) });
      }
      const indexes = result.filteredFindings.map((finding) => finding.index);
      if (indexes.length === 0) return undefined;
      return { indexes, linkUrl: event.entryLink?.url ?? taskConsoleUrl(config.publicBaseUrl, task.id) };
    } catch (error) {
      await store
        .addLog(task.id, "system", `warning: 项目画像输出侧过滤未生效，全部意见照常发布：${messageFromError(error)}`)
        .catch(() => undefined);
      return undefined;
    }
  }

  /** project-profile-design §2.5.7: the summary line of a review task, from the change set detected for its head. */
  async function upstreamImpactLine(
    task: Task,
    reviewViewUrl: string | undefined,
  ): Promise<string | undefined> {
    if (!UPSTREAM_IMPACT_TRIGGERS.has(task.trigger) || !task.mergeRequest || !task.headSha) return undefined;
    try {
      const sets = await store.listExportChangeSets({ projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid });
      const set = sets.find((candidate) => candidate.headSha === task.headSha);
      return upstreamImpactSummaryLine(set, reviewViewUrl);
    } catch {
      return undefined;
    }
  }

  return {
    async beforeWriteback(event) {
      const { task } = event;
      // ModuleReviewComment carries the fields of reporter.ts's ReviewComment the filter reads.
      const filter = await filtered(task, event.extraction.comments as readonly ReviewComment[], event);
      const impactLine = await upstreamImpactLine(task, event.entryLink?.url);
      // Same order as the reporter's footer had it: the filter's line, then the upstream impact line.
      const summaryLines = [
        ...(filter ? [profileFilterSummaryLine(filter.indexes.length, filter.linkUrl)] : []),
        ...(impactLine ? [impactLine] : []),
      ];
      if (!filter && summaryLines.length === 0) return undefined;
      return {
        ...(filter ? { dropCommentIndexes: filter.indexes } : {}),
        ...(summaryLines.length > 0 ? { summaryLines } : {}),
      };
    },

    /**
     * project-profile-design §4.4: once the findings are published, count the rules they cited (1.2 P3-2; was the
     * worker's recordProfileCitations, called just before the hooks). `citedSeqs` is the reporter's, kept to the
     * rules this task was given and to findings that reached the MR. Never throws.
     */
    async afterWriteback({ task, outcome }) {
      const seqs = outcome.citedSeqs;
      if (!seqs?.length) return;
      await store.recordProfileRuleUsage(projectProfileScope(task.project.id), { citedSeqs: [...seqs], at: new Date().toISOString() })
        .catch((error: unknown) => store.addLog(task.id, "system", `项目画像：记录引用次数失败：${messageFromError(error)}`).catch(() => undefined));
    },
  };
}
