import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import {
  fetchProfileNotices,
  fetchProjectEffectiveSettings,
  fetchTokenUsageDashboard,
  type ApprovalItem,
  type ProjectEffectiveSettings,
  type TokenUsageDashboard,
} from "../../api.ts";
import type { ProjectProfileView } from "@ci-agent/shared";
import { ProjectEffectiveRuntime } from "./ProjectSummary.tsx";
import { ProjectRelatedTasks } from "./ProjectRelatedTasks.tsx";
import { queueCounts } from "./model.ts";

const number = new Intl.NumberFormat("zh-CN");
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function Today({ projectId, usage }: { projectId: number; usage?: TokenUsageDashboard | null }) {
  const tokens = usage?.periods.day.total.totalTokens;
  const runs = usage?.operations?.periods.day;
  return (
    <section className="pp-card project-overview-today">
      <div className="pp-card-head"><h2>今日运行</h2><span className="pp-note">上海时间</span></div>
      {tokens !== undefined ? (
        <dl className="project-overview-metrics">
          <div><dt>用量（token）</dt><dd title={number.format(tokens)}>{compact.format(tokens)}</dd></div>
          {runs && <>
            <div><dt>今日创建</dt><dd>{number.format(runs.taskCount)}</dd></div>
            <div><dt>完成</dt><dd>{number.format(runs.completed)}</dd></div>
            <div><dt>失败</dt><dd>{number.format(runs.failed)}</dd></div>
          </>}
        </dl>
      ) : <p className="pp-note" role="status">{usage === undefined ? "正在读取今日用量…" : "暂无法读取今日用量。"}</p>}
      {usage && !runs && <p className="pp-note">暂无法读取任务数量和结果。</p>}
      <div className="pp-card-foot"><Link to={`/profile/${projectId}/usage`}>查看项目用量</Link></div>
    </section>
  );
}

const reviewOverrides = [
  { key: "reviewView.mode", label: "审查视图", value: true, text: "开启", baseline: "默认关闭" },
  { key: "reviewView.timing", label: "审查视图生成时间", value: "immediate", text: "立即生成", baseline: "默认打开时生成" },
  { key: "review.autoResolve", label: "自动解决已修复讨论", value: true, text: "开启", baseline: "默认关闭" },
] as const;

function SettingsDiff({ projectId, effective }: { projectId: number; effective: ProjectEffectiveSettings | null | undefined }) {
  const overrides = reviewOverrides.flatMap((entry) => {
    const setting = effective?.settings.find(({ key }) => key === entry.key);
    if (!setting || setting.source.layer !== "project" || setting.value !== entry.value) return [];
    return [entry];
  });
  return (
    <section className="pp-card project-overview-settings">
      <div className="pp-card-head"><h2>与默认不同的设置 {overrides.length > 0 && <span className="pp-count">{overrides.length}</span>}</h2></div>
      {overrides.length ? <dl className="project-overview-overrides">
        {overrides.map((entry) => <div key={entry.key}><dt>{entry.label}</dt>
          <dd>{entry.text}<span className="pp-note">来源 本项目 · {entry.baseline}</span></dd></div>)}
      </dl> : <p className="pp-note">{effective === undefined ? "正在读取项目设置…"
        : effective === null ? "暂无法核对当前覆盖。" : "未发现审查行为有不同于默认的项目覆盖。"}</p>}
      <div className="pp-card-foot"><Link to={`/profile/${projectId}/settings`}>查看项目设置</Link></div>
    </section>
  );
}

function ProjectAttention({ profile, approvals, canWrite }: { profile: ProjectProfileView; approvals?: ApprovalItem[] | null; canWrite: boolean }) {
  const { projectId } = profile;
  const canEdit = profile.role === "maintainer" && canWrite;
  const [drafts, setDrafts] = useState<number | null>();
  const queue = queueCounts(profile.rules);
  const mine = approvals?.filter((item) => item.project.id === projectId && item.needsYourReview === true);
  const approvalsPath = mine?.[0]?.project.pathWithNamespace ?? profile.projectPath;
  const approvalsUrl = approvalsPath
    ? `/approvals?${new URLSearchParams({ aproject: approvalsPath })}` : "/approvals";
  useEffect(() => {
    if (!canEdit) return;
    let current = true;
    void fetchProfileNotices(projectId).then(
      (view) => { if (current) setDrafts(view.canEdit ? view.own.filter(({ status }) => status === "draft").length : null); },
      () => { if (current) setDrafts(null); },
    );
    return () => { current = false; };
  }, [canEdit, projectId]);
  return (
    <section className="pp-card project-overview-attention">
      <div className="pp-card-head"><h2>本项目待我处理</h2></div>
      <dl className="project-overview-overrides">
        <div><dt><Link to={approvalsUrl}>计划审批</Link></dt><dd>{mine?.length ?? "暂无法确认"}</dd></div>
        {canEdit && <>
          <div><dt><Link to={`/profile/${projectId}/queue`}>规则候选</Link></dt><dd>{queue.pending + queue.due}</dd></div>
          <div><dt><Link to={`/profile/${projectId}/notices`}>变更须知草稿</Link></dt><dd>{drafts ?? "暂无法确认"}</dd></div>
        </>}
      </dl>
    </section>
  );
}

export function ProjectOverviewFacts({ profile, preferenceRevision, approvals, canWrite }: {
  profile: ProjectProfileView;
  preferenceRevision: number;
  approvals?: ApprovalItem[] | null;
  canWrite: boolean;
}) {
  const { projectId, role } = profile;
  const [effective, setEffective] = useState<ProjectEffectiveSettings | null>();
  const [usage, setUsage] = useState<TokenUsageDashboard | null>();
  useEffect(() => {
    let current = true;
    void fetchTokenUsageDashboard(projectId).then(
      (value) => { if (current) setUsage(value); },
      () => { if (current) setUsage(null); },
    );
    return () => { current = false; };
  }, [projectId]);
  useEffect(() => {
    if (role === "reporter") return;
    let current = true;
    void fetchProjectEffectiveSettings(String(projectId)).then(
      (value) => { if (current) setEffective(value); },
      () => { if (current) setEffective(null); },
    );
    return () => { current = false; };
  }, [preferenceRevision, projectId, role]);

  const day = usage?.operations?.periods.day;
  const showToday = profile.hasRetainedReportedReview || Boolean(usage?.periods.day.total.totalTokens
    || day?.taskCount || day?.completed || day?.failed || day?.cancelled || day?.superseded);
  return (
    <div className={`project-overview-facts${showToday ? "" : " no-today"}`}>
      <ProjectEffectiveRuntime profile={profile} preferenceRevision={preferenceRevision} effective={role === "reporter" ? null : effective} />
      {showToday && <Today projectId={projectId} usage={usage} />}
      <ProjectRelatedTasks projectId={projectId} />
      <SettingsDiff projectId={projectId} effective={role === "reporter" ? null : effective} />
      <ProjectAttention profile={profile} approvals={approvals} canWrite={canWrite} />
    </div>
  );
}
