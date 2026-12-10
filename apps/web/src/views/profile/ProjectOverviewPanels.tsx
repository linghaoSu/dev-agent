import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import {
  fetchProfileNotices, fetchTokenUsageDashboard,
  type ApprovalItem, type ProfileNoticesView, type TokenUsageDashboard,
} from "../../api.ts";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { queueCounts } from "./model.ts";
import { settingSource, type ProjectReadinessProgress } from "./ProjectReviewReadiness.tsx";

const countFormat = new Intl.NumberFormat("zh-CN");
const count = (value: number | undefined) => value === undefined ? "暂无法读取" : countFormat.format(value);

export function ProjectToday({ projectId }: { projectId: number }) {
  const [usage, setUsage] = useState<TokenUsageDashboard | null>();
  useEffect(() => {
    let current = true;
    void fetchTokenUsageDashboard(projectId).then(
      (data) => { if (current) setUsage(data); },
      () => { if (current) setUsage(null); },
    );
    return () => { current = false; };
  }, [projectId]);
  const tasks = usage?.operations?.periods?.day;
  return (
    <section className="pp-card project-today">
      <div className="pp-card-head"><h2>今日运行</h2><span className="pp-note">上海时间</span></div>
      {usage === undefined ? <p className="pp-note" role="status">正在读取今日用量…</p> : (
        <dl className="project-summary-details">
          <div><dt>用量（Token）</dt><dd>{count(usage?.periods.day.total.totalTokens)}</dd></div>
          <div><dt>任务数</dt><dd>{count(tasks?.taskCount)}</dd></div>
          <div><dt>完成 / 失败</dt><dd>{tasks ? `${tasks.completed} / ${tasks.failed}` : "暂无法读取"}</dd></div>
        </dl>
      )}
      <Link to={`/profile/${projectId}/usage`}>查看用量</Link>
    </section>
  );
}

const overrideKeys = [
  ["runPreference.defaultAgent", "默认 Agent"],
  ["runPreference.perAgent", "模型与推理强度"],
  ["credential.binding", "凭证"],
  ["reviewView.mode", "审查视图"],
  ["reviewView.timing", "审查视图生成时机"],
  ["review.autoResolve", "自动解决评审讨论"],
  ["skills.roles", "槽位技能"],
  ["skills.extra", "按需技能"],
] as const;

function overrideValue(key: string, value: unknown, readiness: ProjectReadinessProgress): string {
  if (key === "credential.binding") return readiness.credential.label;
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (typeof value === "string") {
    if (key === "runPreference.defaultAgent") return AGENT_LABEL[value as keyof typeof AGENT_LABEL] ?? value;
    if (value === "on_open") return "打开时生成";
    if (value === "immediate") return "立即生成";
    return value;
  }
  return value ? "查看生效设置" : "暂无法确认";
}

export function ProjectOverrideSummary({ projectId, readiness }: {
  projectId: number; readiness: ProjectReadinessProgress | undefined;
}) {
  const rows = readiness?.effective ? overrideKeys.flatMap(([key, label]) => {
    const setting = readiness.effective?.settings.find((entry) => entry.key === key);
    if (!setting || (setting.source.layer !== "project" && (setting.source.layer !== "group" || !readiness.pathMatches))) return [];
    return [{ label, key, source: settingSource(setting.source), value: overrideValue(key, setting.value, readiness) }];
  }) : [];
  const settingsUrl = `/profile/${projectId}/settings`;
  return (
    <section className="pp-card project-overrides">
      <div className="pp-card-head"><h2>与默认不同的设置</h2>{readiness?.effective && <span className="pp-count">{rows.length}</span>}</div>
      {rows.length ? <dl className="project-summary-details">{rows.map(({ key, label, source, value }) =>
        <div key={key}><dt>{label}</dt><dd>{value}</dd><dd className="pp-note">{source}</dd></div>)}</dl>
        : <p className="pp-note">{readiness?.effective && readiness.pathMatches
          ? "已读取的设置沿用系统或部署默认值。" : "暂无法确认所有配置来源。"}</p>}
      <Link to={settingsUrl}>全部设置</Link>
    </section>
  );
}

export function ProjectPending({ profile, approvals }: { profile: ProjectProfileView; approvals: readonly ApprovalItem[] | undefined }) {
  const { projectId, projectPath, role, rules } = profile;
  const [notices, setNotices] = useState<ProfileNoticesView | null>();
  useEffect(() => {
    if (role !== "maintainer") return;
    let current = true;
    void fetchProfileNotices(projectId).then(
      (data) => { if (current) setNotices(data); },
      () => { if (current) setNotices(null); },
    );
    return () => { current = false; };
  }, [projectId, role]);
  const plans = approvals?.filter((approval) => approval.project.id === projectId);
  const approvalPath = plans?.[0]?.project.pathWithNamespace ?? projectPath;
  const draftNotices = notices?.canEdit ? notices.own.filter((notice) => notice.status === "draft").length : undefined;
  const queue = queueCounts(rules);
  return (
    <section className="pp-card project-pending">
      <div className="pp-card-head"><h2>本项目待我处理</h2></div>
      <ul className="project-pending-list">
        <li><Link to={`/profile/${projectId}/queue`}>规则候选</Link><span>{role === "maintainer" ? count(queue.pending + queue.due) : "需要 Maintainer"}</span></li>
        <li><Link to={approvalPath ? `/approvals?aactor=mine&aproject=${encodeURIComponent(approvalPath)}` : "/approvals?aactor=mine"}>计划审批</Link><span>{count(plans?.length)}</span></li>
        <li><Link to={`/profile/${projectId}/notices`}>变更须知草稿</Link><span>{role === "maintainer" ? count(draftNotices) : "需要 Maintainer"}</span></li>
      </ul>
    </section>
  );
}
