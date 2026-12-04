import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import type { ProfileRule } from "@ci-agent/shared";
import { profileAutoPromotedSignals } from "@ci-agent/shared";
import { ApiError, actOnProfileRule } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import {
  CATEGORY_LABEL,
  dateTime,
  duplicateTargets,
  EVIDENCE_LABEL,
  independentSignals,
  isRevivedProfileRule,
  ORIGIN_LABEL,
  parseFixRewrite,
  promotionEligible,
  promotionPolicyLabel,
  QUEUE_TABS,
  queueCounts,
  queueRules,
  REJECT_OTHER,
  REJECT_REASONS,
  rejectionSuppressedUntil,
  rejectNote,
  ruleId,
  shortDate,
  type QueueTab,
  type RejectReason,
} from "./model.ts";
import { backfillEvidenceSince } from "./ProfileBackfill.tsx";
import { LockIcon } from "./ProfileHarvest.tsx";
import { Globs, StrengthBadge } from "./ProfileRulesPages.tsx";
import type { ProfileContext } from "./ProjectProfileView.tsx";

/**
 * 候选审批 (docs/design/project-profile-design.md §2.2.5, §2.2.7, §2.2.9):
 * five tabs over the rule library: candidates waiting for a Maintainer, those
 * in a review window, rules the promotion policy turned on, expired and
 * rejected ones. Every action is the rule-actions API (Maintainer, audited).
 */

type Notify = (message: { tone: "success" | "error"; text: string }) => void;

export function CandidateQueuePage({ context }: { context: ProfileContext }) {
  const { profile, harvest } = context;
  const [tab, setTab] = useState<QueueTab>("pending");
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [search, setSearch] = useSearchParams();
  // §2.2.12: 「来自历史回填」 narrows every tab to candidates carrying backfill evidence.
  const fromBackfill = search.get("source") === "backfill";
  const backfillCount = profile.rules.filter((rule) => backfillEvidenceSince(rule)).length;
  const rules = fromBackfill ? profile.rules.filter((rule) => backfillEvidenceSince(rule)) : profile.rules;
  const counts = queueCounts(rules);
  const list = queueRules(rules, tab);
  const setSource = (backfill: boolean) => {
    const next = new URLSearchParams(search);
    if (backfill) next.set("source", "backfill");
    else next.delete("source");
    setSearch(next, { replace: true });
  };

  return (
    <>
      <div className="pp-chips pp-queue-tabs" role="tablist" aria-label="候选状态">
        {QUEUE_TABS.map((item) => (
          <button aria-selected={tab === item.id} className={tab === item.id ? "on" : undefined} key={item.id} onClick={() => setTab(item.id)} role="tab" type="button">
            {item.label} <span className="pp-count">{counts[item.id]}</span>
          </button>
        ))}
      </div>
      {backfillCount > 0 || fromBackfill ? (
        <div className="pp-chips pp-backfill-source" role="group" aria-label="候选来源">
          <button aria-pressed={!fromBackfill} className={!fromBackfill ? "on" : undefined} onClick={() => setSource(false)} type="button">全部来源</button>
          <button aria-pressed={fromBackfill} className={fromBackfill ? "on" : undefined} onClick={() => setSource(true)} type="button">
            来自历史回填 <span className="pp-count">{backfillCount}</span>
          </button>
        </div>
      ) : null}
      {fromBackfill ? (
        <InlineNotice tone="info">历史回填的证据不计入自动通过的信号数，这些候选不会按生效策略自己生效；日常收集为它们补到足够的近期信号后才会。30 天无人处理会过期，过期后仍可恢复。</InlineNotice>
      ) : null}
      {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
      {tab === "auto" ? (
        <AutoPromotedTable context={context} list={list} onMessage={setMessage} />
      ) : (
        <div className="pp-queue">
          {list.length === 0 ? (
            <p className="settings-card pp-empty">
              这里没有{tab === "pending" || tab === "due" ? "候选" : tab === "expired" ? "过期的候选" : "驳回的候选"}。
              {(tab === "pending" || tab === "due") && harvest && !harvest.state.enabled ? (
                <><br /><span className="pp-faint">定时收集未开启，目前只有 Developer 手工提议的候选会出现在这里。</span></>
              ) : null}
            </p>
          ) : null}
          {list.map((rule) => <CandidateCard context={context} key={rule.seq} onMessage={setMessage} rule={rule} />)}
        </div>
      )}
    </>
  );
}

function AutoPromotedTable({ context, list, onMessage }: { context: ProfileContext; list: ProfileRule[]; onMessage: Notify }) {
  const { profile, projectId, putRule } = context;
  const [busy, setBusy] = useState<number | null>(null);
  const disable = async (rule: ProfileRule) => {
    setBusy(rule.seq);
    try {
      putRule((await actOnProfileRule(projectId, rule.seq, { action: "disable", note: "Maintainer 停用自动通过的规则" })) as ProfileRule);
      onMessage({ tone: "success", text: `${ruleId(rule.seq)} 已停用` });
    } catch (caught) {
      onMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "停用失败" });
      if (caught instanceof ApiError && caught.status === 409) void context.reload();
    } finally {
      setBusy(null);
    }
  };
  if (list.length === 0) {
    return (
      <p className="settings-card pp-empty">
        还没有自动通过的规则。<br />
        <span className="pp-faint">当前策略：{promotionPolicyLabel(profile.settings)}。{profile.settings.promotionPolicy === "manual" ? "所有候选都要人工确认。" : ""}</span>
      </p>
    );
  }
  return (
    <>
      <div className="settings-card">
        <table className="pp-table">
          <thead><tr><th>规则</th><th>依据</th><th>生效时间</th><th aria-label="操作" /></tr></thead>
          <tbody>
            {list.map((rule) => (
              <tr key={rule.seq}>
                <td><Link className="pp-rid" to={`/profile/${projectId}/rules/${rule.seq}`}>{ruleId(rule.seq)}</Link> {rule.title}</td>
                <td>
                  <span className="pp-auto-tag">自动通过 · 依据 {profileAutoPromotedSignals(rule)} 条信号</span>{" "}
                  <span className="pp-faint">{ORIGIN_LABEL[rule.origin]} · {rule.evidence.length} 条证据</span>
                </td>
                <td className="pp-when">{shortDate(rule.confirmedAt ?? rule.updatedAt)}</td>
                <td>
                  {profile.role === "maintainer" ? (
                    <button className="text-button" disabled={busy === rule.seq} onClick={() => void disable(rule)} type="button">停用</button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="pp-note">自动通过的规则保留全部证据，审计里 actor 为系统；Maintainer 可以随时停用。当前策略：{promotionPolicyLabel(profile.settings)}。</p>
    </>
  );
}

function SignalDots({ count, need }: { count: number; need?: number }) {
  const total = Math.min(10, Math.max(count, need ?? 0));
  return (
    <span className="pp-sig" title="独立信号：来自不同 MR；同一 MR 里的多条只算 1 条">
      {Array.from({ length: total }, (_, index) => <i className={index < count ? "on" : undefined} key={index} />)}
      {" "}{count}{need !== undefined ? ` / ${need}` : ""}
    </span>
  );
}

function CandidateCard({ context, rule, onMessage }: { context: ProfileContext; rule: ProfileRule; onMessage: Notify }) {
  const { profile, projectId, putRule } = context;
  const maintainer = profile.role === "maintainer";
  const settings = profile.settings;
  const duplicates = rule.status === "candidate" ? duplicateTargets(rule, profile.rules) : [];
  const targets = profile.rules.filter((item) => item.seq !== rule.seq && (item.status === "active" || item.status === "candidate" || item.status === "disabled"));
  const [mergeInto, setMergeInto] = useState(duplicates[0] ? String(duplicates[0].seq) : "");
  const [reason, setReason] = useState<RejectReason>(REJECT_REASONS[0]);
  const [other, setOther] = useState("");
  const [busy, setBusy] = useState(false);
  const mergedInto = rule.mergedIntoSeq ? profile.rules.find((item) => item.seq === rule.mergedIntoSeq) : undefined;
  const signals = independentSignals(rule);
  const threshold = settings.promotionPolicy === "threshold" ? settings.promotionThreshold : undefined;
  const revived = rule.status === "candidate" && isRevivedProfileRule(rule);
  const eligible = promotionEligible(rule);
  const harvested = rule.origin !== "manual";
  const backfillSince = backfillEvidenceSince(rule);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (caught) {
      onMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "操作失败" });
      if (caught instanceof ApiError && caught.status === 409) void context.reload();
    } finally {
      setBusy(false);
    }
  };
  const single = async (action: Parameters<typeof actOnProfileRule>[2], text: string) => {
    putRule((await actOnProfileRule(projectId, rule.seq, action)) as ProfileRule);
    onMessage({ tone: "success", text });
  };
  const note = rejectNote(reason, other);

  return (
    <section className="settings-card pp-qcard" data-seq={rule.seq}>
      <div className="pp-qtop">
        <div className="pp-qmeta">
          <span className="pp-rid">{ruleId(rule.seq)}</span>
          <StrengthBadge strength={rule.strength} />
          <span className="pp-badge cat">{CATEGORY_LABEL[rule.category]}</span>
          <span>来源：{ORIGIN_LABEL[rule.origin]}</span>
          {rule.createdByUsername ? <span>提议人 {rule.createdByUsername}</span> : null}
          {rule.confidence !== undefined ? (
            <span className="pp-conf">置信度 <i><b style={{ width: `${Math.round(rule.confidence * 100)}%` }} /></i> {Math.round(rule.confidence * 100)}%</span>
          ) : null}
          {harvested ? <SignalDots count={signals} need={rule.status === "candidate" && eligible ? threshold : undefined} /> : null}
          <span className="pp-faint">· {shortDate(rule.createdAt)} {harvested ? "收集" : "提交"}</span>
          {backfillSince ? <span className="pp-backfill-tag">历史回填 · 证据最早 {dateTime(backfillSince).slice(0, 10)}</span> : null}
        </div>
        <div className="pp-rtitle pp-qtitle">{rule.title}</div>
        {rule.body ? <p className="pp-qbody">{rule.body}</p> : null}
        <div className="pp-rsub"><Globs rule={rule} /></div>
        {rule.status === "candidate" && rule.promotionDueAt ? (
          <div className="pp-dup accent">已达到 {threshold ?? signals} 条信号，审批期中：{shortDate(rule.promotionDueAt)} 自动生效，期内驳回即取消</div>
        ) : null}
        {revived ? (
          <div className="pp-dup">⚠ {rule.statusNote}，证据翻倍后重新进入队列；曾被驳回的候选不参与自动通过</div>
        ) : null}
        {duplicates.length > 0 ? (
          <div className="pp-dup">
            ⚠ 可能与 <Link to={`/profile/${projectId}/rules/${duplicates[0]!.seq}`}><b>{ruleId(duplicates[0]!.seq)}</b> {duplicates[0]!.title}</Link>
            {duplicates.length > 1 ? ` 等 ${duplicates.length} 条` : ""} 重复（范围重叠或标题相近）：可以合并，把证据并入 {ruleId(duplicates[0]!.seq)}
          </div>
        ) : null}
        {rule.strength === "avoid" && rule.status === "candidate" ? (
          <InlineNotice tone="warning">AVOID 规则：确认后机器人在范围内不再提这类意见。AVOID 候选不参与任何自动通过，必须人工确认。</InlineNotice>
        ) : null}
        {rule.status === "candidate" && !rule.promotionDueAt && eligible && threshold !== undefined && signals < threshold ? (
          <div className="pp-faint">按频次策略：再有 {threshold - signals} 条独立信号即{settings.promotionDelayDays > 0 ? "进入审批期" : "自动生效"}</div>
        ) : null}
        {rule.status === "candidate" && rule.origin === "manual" && settings.promotionPolicy !== "manual" ? (
          <div className="pp-faint">手工提议的候选不参与自动通过。</div>
        ) : null}
        {rule.status === "rejected" ? (
          <div className="pp-muted">
            {mergedInto ? <>已合并到 <Link to={`/profile/${projectId}/rules/${mergedInto.seq}`}>{ruleId(mergedInto.seq)} {mergedInto.title}</Link></>
              : <>驳回原因：{rule.statusNote ?? "未填写"}</>}
            {" "}· {shortDate(rule.updatedAt)} · 指纹抑制到 {shortDate(rejectionSuppressedUntil(rule))}
          </div>
        ) : null}
        {rule.status === "expired" ? <div className="pp-muted">{shortDate(rule.updatedAt)} 因 30 天无人处理过期。过期不影响 prompt。</div> : null}
      </div>
      <details className="pp-qev" open>
        <summary>证据（{rule.evidence.length}）· 点链接跳到 GitLab 原讨论</summary>
        <QueueEvidence projectId={projectId} rule={rule} />
      </details>
      <div className="pp-qact">
        {rule.status === "candidate" ? (maintainer ? (
          <>
            <div className="pp-buttons">
              <button
                className="text-button primary-button"
                disabled={busy}
                onClick={() => void run(() => single({ action: "confirm", version: rule.version }, `${ruleId(rule.seq)} 已生效，下一个匹配的任务开始注入`))}
                type="button"
              >
                ✓ 确认生效
              </button>
              <Link className="text-button" to={`/profile/${projectId}/rules/${rule.seq}`}>编辑后确认</Link>
              <select aria-label="合并到" disabled={busy || targets.length === 0} onChange={(event) => setMergeInto(event.currentTarget.value)} value={mergeInto}>
                <option value="">合并到…</option>
                {targets.map((item) => <option key={item.seq} value={item.seq}>{ruleId(item.seq)} {item.title.length > 16 ? `${item.title.slice(0, 16)}…` : item.title}</option>)}
              </select>
              <button
                className="text-button"
                disabled={busy || !mergeInto}
                onClick={() => void run(async () => {
                  const result = (await actOnProfileRule(projectId, rule.seq, { action: "merge", intoSeq: Number(mergeInto) })) as { from: ProfileRule; into: ProfileRule };
                  putRule(result.from);
                  putRule(result.into);
                  onMessage({ tone: "success", text: `证据已并入 ${ruleId(result.into.seq)}，${ruleId(rule.seq)} 标记为已合并` });
                })}
                type="button"
              >
                合并
              </button>
            </div>
            <div className="pp-buttons">
              <select aria-label="驳回原因" disabled={busy} onChange={(event) => setReason(event.currentTarget.value as RejectReason)} value={reason}>
                {REJECT_REASONS.map((item) => <option key={item}>{item}</option>)}
              </select>
              {reason === REJECT_OTHER ? (
                <input aria-label="驳回原因说明" className="pp-reason-in" maxLength={200} onChange={(event) => setOther(event.currentTarget.value)} placeholder="写下驳回原因" value={other} />
              ) : null}
              <button
                className="danger-button"
                disabled={busy || (reason === REJECT_OTHER && !note)}
                onClick={() => void run(() => single({ action: "reject", note }, `${ruleId(rule.seq)} 已驳回：${note}`))}
                type="button"
              >
                驳回
              </button>
            </div>
          </>
        ) : (
          <span className="pp-muted"><LockIcon /> 需要 Maintainer 确认。</span>
        )) : rule.status === "expired" ? (
          <>
            <span className="pp-muted">过期的候选不影响 prompt。</span>
            {maintainer ? (
              <button className="text-button" disabled={busy} onClick={() => void run(() => single({ action: "restore" }, `${ruleId(rule.seq)} 已恢复为候选`))} type="button">恢复为候选</button>
            ) : null}
          </>
        ) : (
          <>
            <span className="pp-muted">90 天内同指纹的新候选不入队，新证据会追加到这里；证据翻倍后自动回到队列。</span>
            {maintainer ? (
              <button className="text-button" disabled={busy} onClick={() => void run(() => single({ action: "restore" }, `${ruleId(rule.seq)} 已撤销驳回，回到候选`))} type="button">撤销驳回</button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

/** Evidence with links to the GitLab discussion; fix rewrites as a before / after pair; outcome statistics link to 误报率. */
function QueueEvidence({ rule, projectId }: { rule: ProfileRule; projectId: string }) {
  if (rule.evidence.length === 0) return <p className="pp-faint">手工提议，无外部证据。</p>;
  return (
    <div className="pp-evidence">
      {rule.evidence.map((item) => {
        const rewrite = item.kind === "fix_rewrite" ? parseFixRewrite(item.quote) : undefined;
        return (
          <div className="pp-ev" key={item.id}>
            <div className="pp-ev-head">
              <span>{EVIDENCE_LABEL[item.kind]}{item.authorUsername ? ` · ${item.authorUsername}` : ""} · {shortDate(item.observedAt)}</span>
              <span className="pp-ev-links">
                {item.url ? <a href={item.url} rel="noreferrer" target="_blank">↗ {item.mergeRequestIid ? `!${item.mergeRequestIid} 讨论` : "原讨论"}</a>
                  : item.mergeRequestIid ? <span>!{item.mergeRequestIid}</span> : null}
                {item.kind === "finding_outcome" ? <Link to={`/profile/${projectId}/stats`}>查看统计</Link> : null}
              </span>
            </div>
            {rewrite ? (
              <div className="pp-diffpair">
                <pre className="del">{`bot 修复\n${rewrite.before}`}</pre>
                <pre className="add">{rewrite.after === null ? "最终合入\n（已删除）" : `最终合入\n${rewrite.after}`}</pre>
              </div>
            ) : item.quote ? <q>{item.quote}</q> : null}
          </div>
        );
      })}
    </div>
  );
}
