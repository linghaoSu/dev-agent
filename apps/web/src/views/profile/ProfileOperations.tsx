import { Link } from "react-router-dom";
import { BreakingCard, DependencyCard } from "./ProfileDependencies.tsx";
import { HarvestCard, HarvestRunsSection } from "./ProfileHarvest.tsx";
import { OutputFilterCard } from "./ProfileOutputFilter.tsx";
import { autoDisabledCount, autoPromotedSince, profileEvents, queueCounts, relativeDay, ruleId, statusCounts, summarizeActiveProfileRules } from "./model.ts";
import type { ProfileContext } from "./ProjectProfileView.tsx";

export function ProfileOperations({ context }: { context: ProfileContext }) {
  const { profile, projectId, now } = context;
  const counts = statusCounts(profile.rules);
  const queue = queueCounts(profile.rules);
  const { active, injected, cited, uncited } = summarizeActiveProfileRules(profile.rules);
  const events = profileEvents(profile.rules).slice(0, 2);
  const recent = active
    .filter((rule) => rule.lastCitedAt && !events.some((event) => event.seq === rule.seq))
    .sort((a, b) => (b.lastCitedAt ?? "").localeCompare(a.lastCitedAt ?? ""))
    .slice(0, Math.max(0, 4 - events.length));
  return (
    <>
      <div className="pp-cards">
        <section className="pp-card">
          <div className="pp-card-head"><h2><span className="pp-num">①</span>评审偏好</h2><span className="pp-phase p1">一期</span></div>
          <p className="pp-lead">review、fix 与审查视图任务按本次改动路径挑选生效规则注入 prompt，上限 {profile.settings.injectTokenBudget} token / {profile.settings.injectMaxRules} 条。</p>
          <div className="pp-stats">
            <div className="pp-stat ok"><b>{counts.active}</b><span>生效</span></div>
            <div className="pp-stat warn"><b>{counts.candidate}</b><span>候选待确认</span></div>
            <div className="pp-stat mut"><b>{counts.disabled}</b><span>停用</span></div>
            <div className="pp-stat"><b>{autoPromotedSince(profile.rules, now)}</b><span>自动通过（近 30 天）</span></div>
            <div className="pp-stat"><b>{autoDisabledCount(profile.rules)}</b><span>负信号自动停用</span></div>
          </div>
          <div className="pp-stats pp-stats-sub">
            <span>累计注入 <b>{injected}</b></span>
            <span>命中（违反）<b>{cited}</b></span>
            <span>从未命中 <b>{uncited}</b></span>
          </div>
          {events.length + recent.length > 0 ? (
            <div className="pp-mini">
              {events.map((event) => (
                <Link key={`e${event.seq}`} to={`/profile/${projectId}/rules/${event.seq}`}>
                  <span className="pp-mini-title"><span className="pp-rid">{ruleId(event.seq)}</span> {event.title}</span>
                  <span className={event.kind === "auto_disabled" ? "pp-when pp-danger" : "pp-when"}>{event.text}</span>
                </Link>
              ))}
              {recent.map((rule) => (
                <Link key={rule.seq} to={`/profile/${projectId}/rules/${rule.seq}`}>
                  <span className="pp-mini-title"><span className="pp-rid">{ruleId(rule.seq)}</span> {rule.title}</span>
                  <span className="pp-when">命中 {relativeDay(rule.lastCitedAt, now)}</span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="pp-note">{counts.active === 0 ? "还没有生效规则。" : "生效规则还没有被引用过。"}</p>
          )}
          <div className="pp-card-foot">
            <Link className="text-button" to={`/profile/${projectId}/rules`}>管理偏好</Link>
            <Link className="text-button" to={`/profile/${projectId}/queue`}>候选审批 · {queue.pending + queue.due}</Link>
            <Link className="text-button" to={`/profile/${projectId}/preview`}>预览 prompt</Link>
            {profile.role !== "reporter" ? (
              <Link className="text-button" to={`/profile/${projectId}/rules/new`}>{profile.role === "maintainer" ? "新建偏好" : "提议偏好"}</Link>
            ) : null}
          </div>
        </section>
        <HarvestCard context={context} />
        <OutputFilterCard context={context} />
        <DependencyCard context={context} />
        <BreakingCard context={context} />
      </div>
      <HarvestRunsSection context={context} />
    </>
  );
}
