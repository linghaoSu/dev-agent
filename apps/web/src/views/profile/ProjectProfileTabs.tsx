import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { fetchProjectConnectStatus, fetchTokenUsageDashboard, type ProjectConnectPreviewItem, type TokenUsageDashboard } from "../../api.ts";
import { PROJECT_CONNECT_MISSING_LABELS, ProjectConnectionBadge, ProjectConnectPicker } from "../../components/ProjectConnectSection.tsx";
import { ReviewAutoResolveSettingSection } from "../../components/ReviewAutoResolveSettingSection.tsx";
import { ProjectPromptSettingSection } from "../../components/ProjectPromptSettingSection.tsx";
import { ReviewViewSettingSection } from "../../components/ReviewViewSettingSection.tsx";
import { parentGroupPath, RunPreferenceSection } from "../../components/RunPreferenceSection.tsx";
import { TokenUsageRangeView } from "../TokenUsageDashboardView.tsx";

import { ProjectReviewReadiness } from "./ProjectReviewReadiness.tsx";

export function ProjectRunnerSettings({ profile, onSaved }: { profile: ProjectProfileView; onSaved: () => void }) {
  if (profile.role === "reporter") return <p className="pp-note">项目运行设置需要 Developer 及以上权限。</p>;
  const projectId = String(profile.projectId);
  const label = profile.projectPath ?? `项目 ${projectId}`;
  const query = new URLSearchParams({ scope: `project:${projectId}`, label });
  return (
    <>
      <RunPreferenceSection scope={{ kind: "project", ref: projectId }} scopeLabel={label}
        groupPath={parentGroupPath(profile.projectPath)} onSaved={onSaved} />
      <ProjectPromptSettingSection key={projectId} projectId={projectId} />
      <ReviewViewSettingSection scope="project" projectId={projectId} projectPath={profile.projectPath} />
      <ReviewAutoResolveSettingSection scope="project" projectId={projectId} projectPath={profile.projectPath} />
      <Link to={`/settings/project?${query}`}>管理凭证、忽略规则和技能绑定</Link>
    </>
  );
}

const periodLabels = { day: "今日", week: "本周", month: "本月" } as const;
const formatCount = new Intl.NumberFormat("zh-CN");

export function ProjectUsageTab({ projectId }: { projectId: number }) {
  const [search, setSearch] = useSearchParams();
  const from = search.get("from") ?? "";
  const to = search.get("to") ?? "";
  const dateFormat = /^\d{4}-\d{2}-\d{2}$/;
  const linkedDates = dateFormat.test(from) && dateFormat.test(to) ? { from, to } : undefined;
  const [overview, setOverview] = useState<{ projectId: number; usage: TokenUsageDashboard | null }>();
  useEffect(() => {
    let live = true;
    fetchTokenUsageDashboard(projectId).then(
      (dashboard) => { if (live) setOverview({ projectId, usage: dashboard }); },
      () => { if (live) setOverview({ projectId, usage: null }); },
    );
    return () => { live = false; };
  }, [projectId]);
  const usage = overview?.projectId === projectId ? overview.usage : undefined;

  return (
    <TokenUsageRangeView key={`${projectId}:${from}:${to}`} projectId={projectId} initialDates={linkedDates}
      onReset={linkedDates ? () => {
        const next = new URLSearchParams(search);
        next.delete("from");
        next.delete("to");
        setSearch(next, { replace: true });
      } : undefined}>
      <section className="pp-card">
        <div className="pp-card-head"><h2>项目 Token 用量</h2></div>
        {usage === undefined ? <p className="pp-note" role="status">正在读取用量…</p> : usage === null
          ? <p className="pp-note" role="alert">无法读取项目用量。</p> : (
            <table className="pp-table">
              <thead><tr><th scope="col">周期</th><th scope="col" className="num">总用量</th>
                <th scope="col" className="num">输入</th><th scope="col" className="num">输出</th>
                <th scope="col" className="num">缓存输入</th></tr></thead>
              <tbody>
                {(Object.keys(periodLabels) as Array<keyof typeof periodLabels>).map((period) => {
                  const total = usage.periods[period].total;
                  return <tr key={period}><th scope="row">{periodLabels[period]}</th>
                    <td className="num">{formatCount.format(total.totalTokens)}</td>
                    <td className="num">{formatCount.format(total.inputTokens)}</td>
                    <td className="num">{formatCount.format(total.outputTokens)}</td>
                    <td className="num">{formatCount.format(total.cachedInputTokens)}</td></tr>;
                })}
              </tbody>
            </table>
          )}
      </section>
    </TokenUsageRangeView>
  );
}

export function ProjectConnectionTab({ projectId }: { projectId: number }) {
  const [status, setStatus] = useState<ProjectConnectPreviewItem | null>();
  const [revision, setRevision] = useState(0);
  const [fixOpen, setFixOpen] = useState(false);
  const recheck = () => { setStatus(undefined); setRevision((value) => value + 1); };
  useEffect(() => {
    let live = true;
    fetchProjectConnectStatus([projectId]).then(
      ({ projects }) => { if (live) setStatus(projects[0] ?? null); },
      () => { if (live) setStatus(null); },
    );
    return () => { live = false; };
  }, [projectId, revision]);

  return (
    <>
      <section className="pp-card">
        <div className="pp-card-head"><h2>接入状态</h2>{status ? <ProjectConnectionBadge status={status.status} /> : null}</div>
        {status === undefined ? <p className="pp-note" role="status">正在检测…</p> : status === null
          ? <p className="pp-note" role="alert">无法读取接入状态。</p> : (
            <>
              {status.error ? <p className="pp-note">{status.error}</p> : null}
              {status.missing.length ? (
                <div className="pp-card-foot">
                  {status.missing.map((key) => <span className="chip" key={key}>{PROJECT_CONNECT_MISSING_LABELS[key]}</span>)}
                </div>
              ) : null}
            </>
          )}
        <div className="pp-card-foot">
          <button className="text-button" type="button" disabled={status === undefined}
            onClick={recheck}>重新检测</button>
          {status?.status === "unconfigured" || status?.status === "partial" ? (
            <button className="text-button" type="button" onClick={() => setFixOpen(true)}>检查并修复接入</button>
          ) : null}
          <Link className="text-button" to="/settings/project#project-connection">管理接入</Link>
        </div>
        {fixOpen && <ProjectConnectPicker initialProjectId={projectId} onClose={() => { setFixOpen(false); recheck(); }} />}
      </section>
      <ProjectReviewReadiness connection={status} key={revision} projectId={projectId} />
    </>
  );
}
