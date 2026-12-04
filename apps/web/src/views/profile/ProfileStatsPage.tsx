import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProfileOutcomeStatsView } from "@ci-agent/shared";
import { ApiError, fetchProfileOutcomeStats } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { StatusBadge } from "./ProfileRulesPages.tsx";
import {
  calibrationRuleFor,
  falsePositiveRows,
  findingCategoryLabel,
  isAutoDisabledProfileRule,
  ruleId,
  shortDate,
} from "./model.ts";
import type { ProfileContext } from "./ProjectProfileView.tsx";

/**
 * 误报率 (docs/design/project-profile-design.md §2.2.1, §2.2.6): how the bot's
 * findings ended over 90 days, by category × severity, and how findings citing
 * each rule ended. Read-only for everyone who can open the profile.
 */
export function OutcomeStatsPage({ context }: { context: ProfileContext }) {
  const { projectId, profile } = context;
  const [stats, setStats] = useState<ProfileOutcomeStatsView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setStats(null);
    fetchProfileOutcomeStats(projectId)
      .then((result) => { if (!cancelled) { setStats(result); setError(null); } })
      .catch((caught) => { if (!cancelled) setError(caught instanceof ApiError ? caught.message : "无法读取误报率统计"); });
    return () => { cancelled = true; };
  }, [projectId]);

  if (error && !stats) return <InlineNotice tone="error" title="无法读取误报率">{error}</InlineNotice>;
  if (!stats) return <p className="pp-note">加载中…</p>;

  if (stats.groups.length === 0) {
    return (
      <p className="settings-card pp-empty pp-empty-tall">
        还没有 finding 处理结果。<br />
        <span className="pp-faint">开启定时收集后，每个已结束 MR 上 bot 意见的认可 / 否决会在这里统计；每个类别至少 10 个样本才显示误报率。</span>
      </p>
    );
  }

  const rows = falsePositiveRows(stats.groups);
  const rateLimit = profile.settings.negativeDisableRate;
  const ruleRows = stats.rules.filter((rule) => rule.acceptCount + rule.rejectCount > 0);

  return (
    <>
      <section className="settings-section">
        <div className="settings-label">
          <h3>按类别的误报率</h3>
          <p>误报率 = 否决 /（认可 + 否决），窗口 90 天（{shortDate(stats.since)} 起）；样本（认可 + 否决）不足 10 条不出结论；≥ 60% 自动生成一条校准候选。</p>
        </div>
        <div className="settings-card">
          <table className="pp-table pp-fp-table">
            <thead><tr><th>类别 / 严重度</th><th>误报率</th><th>认可</th><th>否决</th><th>忽略（不计入）</th><th aria-label="校准候选" /></tr></thead>
            <tbody>
              {rows.map((row) => {
                const calibration = row.tone === "danger" ? calibrationRuleFor(row, profile.rules) : undefined;
                return (
                  <tr key={`${row.category}/${row.severity}`}>
                    <td>{findingCategoryLabel(row.category)} / {row.severity}</td>
                    <td>
                      {row.insufficient ? <span className="pp-faint">样本不足（{row.decided}）</span> : (
                        <>
                          <span className="pp-fp-bar"><i className={`pp-tone-bg-${row.tone}`} style={{ width: `${Math.round((row.rate ?? 0) * 100)}%` }} /></span>
                          <b className={row.tone === "danger" ? "pp-danger" : undefined}>{Math.round((row.rate ?? 0) * 100)}%</b>
                        </>
                      )}
                    </td>
                    <td>{row.accepted}</td>
                    <td>{row.rejected}</td>
                    <td className="pp-faint">{row.ignored}</td>
                    <td>
                      {row.tone === "danger" ? (calibration ? (
                        <Link className="pp-accent" to={calibration.status === "candidate" ? `/profile/${projectId}/queue` : `/profile/${projectId}/rules/${calibration.seq}`}>
                          校准{calibration.status === "candidate" ? "候选" : "规则"} {ruleId(calibration.seq)} →
                        </Link>
                      ) : <span className="pp-faint">下次收集生成校准候选</span>) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-label">
          <h3>规则的认可率</h3>
          <p>只统计带「依据 P-n」尾注的意见；用于负信号自动停用（当前阈值：否决 ≥ {profile.settings.negativeDisableThreshold} 次且否决率 ≥ {Math.round(rateLimit * 100)}%{profile.settings.negativeAutoDisable ? "" : "，已关闭"}）。</p>
        </div>
        <div className="settings-card">
          {ruleRows.length === 0 ? (
            <p className="pp-empty">还没有带「依据 P-n」尾注的意见被判定。</p>
          ) : (
            <table className="pp-table pp-fp-table">
              <thead><tr><th>规则</th><th>认可</th><th>否决</th><th>否决率</th><th>状态</th></tr></thead>
              <tbody>
                {ruleRows.map((item) => {
                  const rule = profile.rules.find((candidate) => candidate.seq === item.seq);
                  const rate = item.acceptRate === null ? null : 1 - item.acceptRate;
                  return (
                    <tr key={item.seq}>
                      <td><Link className="pp-rid" to={`/profile/${projectId}/rules/${item.seq}`}>{ruleId(item.seq)}</Link> {item.title}</td>
                      <td>{item.acceptCount}</td>
                      <td>{item.rejectCount}</td>
                      <td className={rate !== null && rate >= rateLimit ? "pp-danger" : undefined}>{rate === null ? "—" : `${Math.round(rate * 100)}%`}</td>
                      <td>
                        {rule && isAutoDisabledProfileRule(rule) ? (
                          <><span className="pp-badge st-disabled">已自动停用</span> <span className="pp-faint">{shortDate(rule.updatedAt)}</span></>
                        ) : <StatusBadge status={item.status} />}
                        {item.staleSince ? <span className="pp-flag"> ⚠ 可能过期</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-label"><h3>判定口径</h3></div>
        <div className="settings-card pp-kv-card">
          <dl className="pp-kv pp-kv-wide">
            <dt>认可</dt><dd>锚定行在后续提交里被修改，且讨论已 resolve</dd>
            <dt>否决</dt><dd>未改动就 resolve；或回复「不修复 / as designed / 暂不处理」等，或经 agent 判为反对</dd>
            <dt>忽略</dt><dd>MR 结束时讨论仍未 resolve、锚定行未变；不计入误报率</dd>
            <dt>不采用</dt><dd>👍 等正面表情</dd>
          </dl>
        </div>
      </section>
    </>
  );
}
