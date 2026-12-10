import type { ReactNode } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";

import { autoPromotedSince, queueCounts, statusCounts, summarizeActiveProfileRules } from "./model.ts";
import { ProfileOperations } from "./ProfileOperations.tsx";
import type { ProfileContext } from "./ProjectProfileView.tsx";

export const conventionPages = [
  ["conventions", "约定概览"],
  ["rules", "评审偏好"],
  ["queue", "候选审批"],
  ["stats", "误报率"],
  ["harvest", "收集设置"],
  ["filter", "输出侧过滤"],
  ["preview", "Prompt 预览"],
  ["dependencies", "依赖关系"],
  ["notices", "变更须知"],
] as const;

export function ProfileConventionsLayout({ context, activePage, children }: {
  context: ProfileContext;
  activePage: string;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const { projectId, profile } = context;
  const base = `/profile/${projectId}`;
  const queue = queueCounts(profile.rules);
  const badges: Partial<Record<(typeof conventionPages)[number][0], number>> = {
    rules: statusCounts(profile.rules).all,
    queue: queue.pending + queue.due,
  };

  return (
    <div className="pp-conventions-layout">
      <nav aria-label="项目约定" className="pp-conventions-nav">
        {conventionPages.map(([page, label]) => {
          const count = badges[page];
          return (
            <NavLink end={page !== "rules"} key={page} to={`${base}/${page}`}>
              <span>{label}</span>
              {count !== undefined && <span className={page === "queue" && count > 0 ? "pp-count warn" : "pp-count"}>
                {count}
              </span>}
            </NavLink>
          );
        })}
      </nav>
      <div className="pp-conventions-body">
        <select aria-label="项目约定子页" className="agent-select pp-conventions-select" value={activePage}
          onChange={({ currentTarget }) => void navigate(`${base}/${currentTarget.value}`)}>
          {conventionPages.map(([page, label]) => <option key={page} value={page}>
            {page in badges ? `${label}（${badges[page]}）` : label}
          </option>)}
        </select>
        {children}
      </div>
    </div>
  );
}

export function ProfileConventionsOverview({ context }: { context: ProfileContext }) {
  const { profile, projectId, now } = context;
  const base = `/profile/${projectId}`;
  const counts = statusCounts(profile.rules);
  const queue = queueCounts(profile.rules);
  const { injected, cited, uncited } = summarizeActiveProfileRules(profile.rules);
  const metrics = [
    ["生效", counts.active],
    ["候选待确认", queue.pending + queue.due],
    ["停用", counts.disabled],
    ["自动通过（近 30 天）", autoPromotedSince(profile.rules, now)],
  ] as const;

  return (
    <>
    <section className="pp-card pp-conventions-overview" aria-label="约定概览">
      <dl className="pp-conventions-metrics">
        {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      <p className="pp-note">累计注入 {injected} 次 · 命中（违反）{cited} 次 · 从未命中 {uncited} 条</p>
      <div className="pp-card-foot">
        <Link className="text-button" to={`${base}/rules`}>管理偏好</Link>
        <Link className="text-button" to={`${base}/queue`}>候选审批 · {queue.pending + queue.due}</Link>
        <Link className="text-button" to={`${base}/preview`}>预览 prompt</Link>
      </div>
    </section>
    <details className="pp-card">
      <summary>评审偏好与画像运行记录</summary>
      <ProfileOperations context={context} />
    </details>
    </>
  );
}
