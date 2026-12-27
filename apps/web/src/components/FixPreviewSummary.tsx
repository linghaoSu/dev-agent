import { useRef } from "react";
import { ChevronDown } from "lucide-react";
import { publicFixPreview, type PreviewFailure, type PreviewStage } from "@ci-agent/shared";
import type { Task } from "../api.ts";
import type { TaskLocale } from "./task-i18n.ts";
import { TaskFact } from "./BrowserArtifactsPanel.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";

const failures: Record<PreviewFailure, [string, string]> = {
  route_missing: ["目标返回 404。请核对授权路径。", "The target returned 404. Check the authorized route."],
  access_denied: ["访问被拒绝。请核对测试账号权限。", "Access denied. Check the test account permissions."],
  build_pending: ["构建尚未就绪。对应提交部署完成后可复验。", "Build pending. Recheck after this commit is deployed."],
  empty_data: ["接口数据为空，无法对照页面。", "The API returned no data to compare."],
  version_mismatch: ["预览指向其他提交。部署匹配的版本后可复验。", "The preview serves another commit. Recheck after the matching build is deployed."],
  revision_unknown: ["未能确认预览版本。", "The preview version could not be confirmed."],
  api_unavailable: ["未取得可核对的接口响应。", "No verifiable API response was available."],
  comparison_failed: ["页面与接口的总数或字段不一致。", "The page and API disagree on totals or fields."],
  navigation_failed: ["无法加载已授权的预览页面。", "The authorized preview could not be loaded."],
  binding_changed: ["授权目标或提交已变化，请核对原任务。", "The authorized target or commit changed. Check the original run."],
  check_failed: ["检查未完成，请核对失败步骤。", "The check did not finish. Inspect the failed step."],
  evidence_missing: ["没有足够的证据确认复验结果。", "There is insufficient evidence to confirm the result."],
};

export function previewOf(task: Task) {
  if (task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || !task.payload || typeof task.payload !== "object") return;
  const data = task.payload as Record<string, unknown>;
  const receipt = publicFixPreview(task.id, data.fixPreview);
  const failed = publicFixPreview(task.id, data.fixPreviewRetry);
  const current = task.status === "COMPLETED" ? receipt : failed ?? receipt;
  if (!current) return;
  return { current, previous: current === receipt && failed?.sha === current.sha ? failed : undefined };
}

/** Reuse the selected run's facts and disclosure. No URLs, raw assertion
 * details or editable targets are needed to return to a failed phase. */
export function FixPreviewSummary({ task, preview, locale }: {
  task: Task; preview: NonNullable<ReturnType<typeof previewOf>>; locale: TaskLocale;
}) {
  const times = useRef<HTMLDetailsElement>(null);
  const failed = useRef<HTMLDivElement>(null);
  const en = locale === "en";
  const t = (zh: string, english: string) => en ? english : zh;
  const { current, previous } = preview;
  const facts = current.evidence;
  const unavailable = t("不可用", "Unavailable");
  const completed = task.status === "COMPLETED" && Boolean(current.count);
  const legacyMatch = completed && !facts && current.source === "playwright";
  const mismatch = facts?.versionMatch === false || facts?.reason === "version_mismatch";
  const matched = !mismatch && (facts?.versionMatch === true || legacyMatch);
  const observed = matched && facts?.apiAvailable === true;
  const compare = (value?: boolean) => !observed || value === undefined ? unavailable : value ? t("相符", "Match") : t("不符", "Mismatch");
  const reason = mismatch ? "version_mismatch" : facts?.reason;
  const verified = completed && !reason && observed && facts?.fieldsMatch === true && facts.totalMatches === true;
  const status = verified ? t("页面与接口相符", "Page and API match")
    : !completed || reason ? t("待复验", "Awaiting recheck") : t("已记录部分证据", "Partial evidence");
  const pipeline = Boolean(current.pipelineId) || facts?.source === "pipeline";
  const source = current.pipelineId ? t(`流水线 #${current.pipelineId}`, `Pipeline #${current.pipelineId}`)
    : pipeline ? t("部署流水线", "Deployment pipeline") : "Playwright";
  const detail = reason ? failures[reason][en ? 1 : 0]
    : completed ? t(`${source} 记录了 ${current.count} 项检查。`, `${source} recorded ${current.count} checks.`)
      : t("仅复验已推送的提交，不会再次推送。", "Only the published commit is checked. No new push is made.");
  const labels: Record<PreviewStage | "queue" | "browser", string> = {
    queue: t("排队", "Queue"), prepare: t("预览准备", "Preparation"), browser: t("其中浏览器执行器", "Browser setup (included)"),
    login: t("登录", "Sign-in"), page: t("站点页面", "Site page"), api: t("业务接口", "Business API"),
  };
  const queued = facts?.retry ? null : Date.parse(task.startedAt ?? "") - Date.parse(task.createdAt);
  const durations = { queue: queued, prepare: facts?.prepareMs, browser: facts?.browserMs,
    login: facts?.loginMs, page: facts?.pageMs, api: facts?.apiMs };
  const duration = (ms?: number | null) => ms === null ? t("未执行", "Not run")
    : ms === undefined || !Number.isFinite(ms) || ms < 0 ? unavailable
      : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
  const longestStep = () => {
    if (facts?.source !== "playwright") return;
    // Browser setup is inside preparation. API requests can overlap page work.
    const measured = [];
    for (const stage of ["queue", "prepare", "login", "page"] as const) {
      const ms = durations[stage];
      if (ms === null) continue;
      if (ms === undefined || !Number.isFinite(ms) || ms < 0) return;
      measured.push({ label: labels[stage], ms });
    }
    const [first, second] = measured.sort((a, b) => b.ms - a.ms);
    if (!second || duration(first.ms) === duration(second.ms)) return;
    return t(` · 已记录的串行步骤中，${first.label}耗时最长（${duration(first.ms)}）`,
      ` · Longest measured sequential step · ${first.label} (${duration(first.ms)})`);
  };
  const locate = () => {
    if (!times.current || !failed.current) return;
    times.current.open = true;
    failed.current.focus({ preventScroll: true });
    failed.current.scrollIntoView({ block: "nearest" });
  };
  const api = facts?.apiRef ? `API #${facts.apiRef}` : unavailable;
  const before = task.headSha && /^[0-9a-f]{40}$/.test(task.headSha) ? task.headSha.slice(0, 12) : unavailable;
  return (
    <>
      <InlineNotice tone={verified ? "success" : !completed || reason ? "warning" : "info"} title={status}
        action={facts?.failedStage && <button className="link-button" type="button" onClick={locate}>
          {t("定位失败步骤", "Show failed step")}
        </button>}>
        {detail}
      </InlineNotice>
      <div className="task-facts" role="group" aria-label={t("修复预览证据", "Fix preview evidence")}>
        <TaskFact label={t("批准版本", "Approved commit")} value={before} />
        <TaskFact label={t("修复提交", "Fix commit")} value={current.sha.slice(0, 12)} />
        <TaskFact label={t("预览版本", "Preview build")} value={matched ? current.sha.slice(0, 12) : mismatch ? t("不符", "Mismatch") : unavailable} />
        <TaskFact label={t("授权接口", "Authorized API")} value={api} />
        <TaskFact label={t("页面与接口总数", "Totals")} value={compare(facts?.totalMatches)} />
        <TaskFact label={t("页面与接口字段", "Fields")} value={compare(facts?.fieldsMatch)} />
      </div>
      <details className="review-overview-runtime" ref={times}>
        <summary>{t("复验步骤与耗时", "Preview steps and timings")} · {source}{longestStep()} <ChevronDown aria-hidden="true" size={15} /></summary>
        <div>
          {previous?.evidence?.reason && <p>{t("上次复验", "Previous attempt")} · {failures[previous.evidence.reason][en ? 1 : 0]}</p>}
          <p className="review-view-tasks-hint">{facts?.retry
            ? t("仅复验，未重新准备执行镜像。", "This recheck skipped runner image setup.")
            : t("执行镜像的准备耗时未单独记录。", "Runner image setup was not timed separately.")}</p>
          <div className="task-facts">
            {(Object.keys(labels) as Array<keyof typeof labels>).map(stage => {
              const isFailure = stage === facts?.failedStage;
              return <div key={stage} ref={isFailure ? failed : undefined} tabIndex={isFailure ? -1 : undefined}>
                <TaskFact label={labels[stage] + (isFailure ? t(" · 失败", " · Failed") : "")} value={duration(durations[stage])} />
              </div>;
            })}
          </div>
          <p className="review-view-tasks-hint">{pipeline
            ? t("流水线未上报的分项耗时显示为不可用。", "Timings omitted by the pipeline are unavailable.")
            : t("浏览器执行器按需启动，每次复验使用新会话。站点页面和业务接口的耗时可能重叠。",
              "The browser starts on demand. Each check uses a fresh session. Page and API timings may overlap.")}</p>
        </div>
      </details>
    </>
  );
}
