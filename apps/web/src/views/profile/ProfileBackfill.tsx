import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { ProfileBackfillEstimate, ProfileBackfillSummary, ProfileBackfillView, ProfileRule } from "@ci-agent/shared";
import { PROFILE_BACKFILL_MIN_BUDGET } from "@ci-agent/shared";
import {
  addProfileBackfillBudget,
  ApiError,
  estimateProfileBackfill,
  extendProfileBackfill,
  fetchProfileBackfill,
  pauseProfileBackfill,
  resumeProfileBackfill,
  skipProfileBackfillMergeRequest,
  startProfileBackfill,
} from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { compactTokens, dateTime } from "./model.ts";
import type { ProfileContext } from "./ProjectProfileView.tsx";

/**
 * 历史回填 (docs/design/project-profile-design.md §2.2.12): the block at the
 * bottom of the overview's harvest card. Maintainers start, pause, resume,
 * top up and skip; everyone else sees the progress read-only.
 */

const POLL_MS = 15_000;
const taskLink = (taskId: string) => `/tasks?task=${encodeURIComponent(taskId)}`;
const day = (iso: string | undefined) => (iso ? dateTime(iso).slice(0, 10) : "—");
const percent = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0);

/** §2.2.12: the candidate carries evidence a backfill batch wrote. */
export function backfillEvidenceSince(rule: Pick<ProfileRule, "evidence">): string | undefined {
  const dates = rule.evidence.filter((item) => item.backfill).map((item) => item.observedAt).sort();
  return dates[0];
}

type Message = { tone: "success" | "error" | "info" | "warning"; text: ReactNode };

export function BackfillSection({ context }: { context: ProfileContext }) {
  const { projectId } = context;
  const [view, setView] = useState<ProfileBackfillView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [estimate, setEstimate] = useState<ProfileBackfillEstimate | null>(null);
  const [estimateMode, setEstimateMode] = useState<"initial" | "extend">("initial");
  const [add, setAdd] = useState(300_000);

  const load = useCallback(async () => {
    try {
      setView(await fetchProfileBackfill(projectId));
      setLoadError(null);
    } catch (caught) {
      setLoadError(caught instanceof ApiError ? caught.message : "无法读取回填状态");
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const running = view?.backfill?.status === "running";
  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [running, load]);

  const act = async (work: () => Promise<ProfileBackfillView>, success: string) => {
    setBusy(true);
    setMessage(null);
    try {
      setView(await work());
      setMessage({ tone: "success", text: success });
    } catch (caught) {
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "操作失败" });
      void load();
    } finally {
      setBusy(false);
    }
  };

  const openEstimate = async (mode: "initial" | "extend") => {
    setBusy(true);
    setMessage(null);
    try {
      setEstimateMode(mode);
      setEstimate(await estimateProfileBackfill(projectId, mode === "extend" ? { extend: true } : {}));
    } catch (caught) {
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "无法预估回填范围" });
    } finally {
      setBusy(false);
    }
  };

  if (!view) {
    return (
      <div className="pp-backfill" data-testid="profile-backfill">
        <BackfillHead />
        {loadError ? (
          <InlineNotice tone="error" action={<button className="text-button" onClick={() => void load()} type="button">重试</button>}>{loadError}</InlineNotice>
        ) : <div className="pp-faint">加载中…</div>}
      </div>
    );
  }

  const maintainer = view.role === "maintainer";
  const backfill = view.backfill;
  return (
    <div className="pp-backfill" data-testid="profile-backfill">
      {!backfill ? (
        <>
          <BackfillHead />
          <div className="pp-faint">
            日常收集只回看最近 30 天。回填可处理仓库全部历史或自定义起始日期起、到日常收集开始处为止已结束的 MR：写入 bot
            历史意见的认可 / 否决 / 忽略结局，并从人工评审评论及评论后的修复对比里提炼候选规则进入审批队列。用独立预算，不占月度额度；完成后还可继续往前扩展更早历史。
          </div>
          {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
          <div className="pp-backfill-actions">
            {maintainer ? (
              <button className="text-button primary-button" disabled={busy} onClick={() => void openEstimate("initial")} type="button">
                {busy ? "正在统计范围内的 MR…" : "回填全部历史评审"}
              </button>
            ) : <span className="pp-faint">只有 Maintainer 能发起回填</span>}
          </div>
        </>
      ) : (
        <BackfillProgress
          add={add}
          backfill={backfill}
          busy={busy}
          maintainer={maintainer}
          maxBudget={view.maxBudget}
          message={message}
          onAdd={() => void act(() => addProfileBackfillBudget(projectId, add), `已追加 ${compactTokens(add)} token`)}
          onAddChange={setAdd}
          onExtend={() => void openEstimate("extend")}
          onPause={() => void act(() => pauseProfileBackfill(projectId), "已暂停：当前批次跑完后不再开始下一批")}
          onResume={() => void act(() => resumeProfileBackfill(projectId), "已继续，下一批已排队")}
          onSkip={(iid) => void act(() => skipProfileBackfillMergeRequest(projectId, iid), `已跳过 !${iid}，继续回填`)}
          onOpenQueue={() => void context.reload()}
          projectId={projectId}
        />
      )}
      {estimate ? (
        <BackfillConfirmDialog
          busy={busy}
          initialEstimate={estimate}
          projectId={projectId}
          firstTaskAt={view.firstTaskAt}
          mode={estimateMode}
          onCancel={() => setEstimate(null)}
          onConfirm={(budget, rangeFrom) => {
            const work = estimateMode === "extend"
              ? () => extendProfileBackfill(projectId, { tokenBudget: budget, ...(rangeFrom ? { rangeFrom } : {}) })
              : () => startProfileBackfill(projectId, { tokenBudget: budget, ...(rangeFrom ? { rangeFrom } : {}) });
            const okText = estimateMode === "extend" ? "已开始扩展回填，下一批已排队" : "已开始回填，第 1 批已排队";
            void act(work, okText).then(() => setEstimate(null));
          }}
        />
      ) : null}
    </div>
  );
}

function BackfillHead({ state, tone, range }: { state?: string; tone?: string; range?: string }) {
  return (
    <div className="pp-backfill-head">
      <h3>历史回填{state ? <span className={`pp-backfill-state ${tone ?? ""}`}>{state}</span> : null}</h3>
      {range ? <span className="pp-faint">{range}</span> : null}
    </div>
  );
}

function BackfillProgress({ backfill, maintainer, busy, message, add, maxBudget, projectId, onExtend, onPause, onResume, onAdd, onAddChange, onSkip, onOpenQueue }: {
  backfill: ProfileBackfillSummary;
  maintainer: boolean;
  busy: boolean;
  message: Message | null;
  add: number;
  maxBudget: number;
  projectId: string;
  onExtend: () => void;
  onPause: () => void;
  onResume: () => void;
  onAdd: () => void;
  onAddChange: (value: number) => void;
  onSkip: (iid: number) => void;
  onOpenQueue: () => void;
}) {
  const left = backfill.total - backfill.cursorIndex;
  const over = backfill.tokensUsed >= backfill.tokenBudget;
  const status = backfill.status === "completed" ? { label: "已完成", tone: "ok" }
    : backfill.status === "running" ? { label: "进行中", tone: "run" }
      : backfill.pausedReason === "budget" ? { label: "预算已用完", tone: "warn" }
        : backfill.pausedReason === "failures" ? { label: "批次失败，已暂停", tone: "err" }
          : backfill.pausedReason === "interrupted" ? { label: "已中断", tone: "warn" }
            : { label: "已暂停", tone: "warn" };
  const perMergeRequest = backfill.cursorIndex > 0 ? backfill.tokensUsed / backfill.cursorIndex : 0;
  return (
    <>
      <BackfillHead range={`${day(backfill.rangeFrom)} ~ ${day(backfill.rangeTo)}`} state={status.label} tone={status.tone} />
      <div>
        <div className="pp-backfill-row"><span>MR <b>{backfill.cursorIndex}</b> / {backfill.total}</span><span className="pp-faint">{percent(backfill.cursorIndex, backfill.total)}%</span></div>
        <div className="pp-meter mr"><i style={{ width: `${percent(backfill.cursorIndex, backfill.total)}%` }} /></div>
      </div>
      <div>
        <div className="pp-backfill-row">
          <span>token <b>{compactTokens(backfill.tokensUsed)}</b> / {compactTokens(backfill.tokenBudget)} 回填预算</span>
          <span className={over ? "pp-tone-danger" : "pp-faint"}>{percent(backfill.tokensUsed, backfill.tokenBudget)}%</span>
        </div>
        <div className={over ? "pp-meter warn" : "pp-meter"}><i style={{ width: `${percent(backfill.tokensUsed, backfill.tokenBudget)}%` }} /></div>
      </div>
      <div className="pp-backfill-grid">
        <div><b>{backfill.outcomesWritten}</b>finding 结局</div>
        <div><b>{backfill.candidatesCreated}</b>新候选</div>
        <div><b>{backfill.evidenceAdded}</b>补证据</div>
        <div><b>{backfill.batches}</b>已完成批次</div>
      </div>
      {backfill.status === "running" ? (
        <p>
          {backfill.currentTaskId
            ? <>第 {backfill.batches + 1} 批运行中：<Link className="pp-accent" to={taskLink(backfill.currentTaskId)}>任务 {backfill.currentTaskId.slice(0, 4)}…</Link>。</>
            : <>下一批{backfill.nextBatchAt ? `约 ${dateTime(backfill.nextBatchAt).slice(11)} ` : ""}开始（批次之间间隔约 1 分钟）。</>}
          {" "}同一项目的回填批次与日常收集不会同时运行。
        </p>
      ) : null}
      {backfill.status === "paused" && backfill.pausedReason === "interrupted" ? (
        <InlineNotice tone="warning">
          回填在{backfill.pausedAt ? ` ${dateTime(backfill.pausedAt)} ` : ""}被中断（服务重启，或批次任务没有正常结束{backfill.lastError ? `：${backfill.lastError}` : ""}）。回填不会自动续跑，点「继续回填」从第 {backfill.cursorIndex + 1} 个 MR 接着处理。
        </InlineNotice>
      ) : null}
      {backfill.status === "paused" && backfill.pausedReason === "user" ? (
        <p>{backfill.pausedAt ? `${dateTime(backfill.pausedAt)} ` : ""}{backfill.pausedByUsername ? `由 @${backfill.pausedByUsername} ` : ""}暂停。继续后从第 {backfill.cursorIndex + 1} 个 MR 接着处理，已写入的结局和候选不会重复。</p>
      ) : null}
      {backfill.status === "paused" && backfill.pausedReason === "budget" ? (
        <InlineNotice tone="warning">
          回填预算用完，已自动暂停。还剩 <b>{left}</b> 个 MR
          {perMergeRequest > 0 ? <>，按本次回填的均值估计还需约 <b>{compactTokens(Math.round(perMergeRequest * left))}</b> token</> : null}。
        </InlineNotice>
      ) : null}
      {backfill.status === "paused" && backfill.pausedReason === "failures" ? (
        <div className="pp-pause">
          <span>
            <b>第 {backfill.batches + 1} 批失败，回填已暂停</b>{backfill.stuckIid ? <>，卡在 !{backfill.stuckIid}</> : null}。
            {backfill.lastError ? <> 错误：<code>{backfill.lastError}</code>。</> : null} 批次内的 GitLab 请求已自动重试过；回填不会自动续跑。游标停在第 {backfill.cursorIndex} 个 MR 之后，重试从这里开始。
          </span>
        </div>
      ) : null}
      {backfill.status === "completed" ? (
        <p>
          {backfill.completedAt ? `${dateTime(backfill.completedAt)} ` : ""}完成：{backfill.total} 个 MR，用掉 {compactTokens(backfill.tokensUsed)} token
          {backfill.skippedIids.length > 0 ? `，跳过 ${backfill.skippedIids.map((iid) => `!${iid}`).join("、")}` : ""}。之后的 MR 由日常收集接续。回填出来的候选不会自动通过，需要在审批队列里确认。
        </p>
      ) : null}
      {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
      {maintainer && backfill.status === "paused" && backfill.pausedReason !== "budget" && over ? (
        <InlineNotice tone="warning">
          回填预算已用完（失败的批次也计入预算）。追加预算后可以{backfill.pausedReason === "failures" ? "重试" : "继续"}
          {backfill.pausedReason === "failures" && backfill.stuckIid ? `；也可以直接跳过 !${backfill.stuckIid}（不消耗 token），${backfill.total - backfill.cursorIndex <= 1 ? "它是最后一个 MR，跳过即完成回填" : "之后的批次仍需要预算"}` : ""}。
        </InlineNotice>
      ) : null}
      {maintainer && backfill.status !== "completed" ? (
        <div className="pp-backfill-actions">
          {backfill.status === "running" ? (
            <>
              <button className="text-button" disabled={busy} onClick={onPause} type="button">暂停</button>
              <span className="pp-faint">暂停后当前批次会跑完，不再开始下一批</span>
            </>
          ) : backfill.pausedReason === "budget" || over ? (
            <>
              <span>追加</span>
              <input
                aria-label="追加预算（token）"
                min={100_000}
                onChange={(event) => onAddChange(Math.max(0, Math.round(Number(event.target.value) || 0)))}
                step={100_000}
                type="number"
                value={add}
              />
              <span>token</span>
              <button className="text-button primary-button" disabled={busy || add < 1 || backfill.tokenBudget + add > maxBudget} onClick={onAdd} type="button">
                {backfill.pausedReason === "budget" ? "追加并继续" : "追加预算"}
              </button>
              {/* Skipping spends no tokens: still offered when the budget is at the cap. */}
              {backfill.pausedReason === "failures" && backfill.stuckIid ? (
                <button className="text-button" disabled={busy} onClick={() => onSkip(backfill.stuckIid!)} type="button">跳过 !{backfill.stuckIid} 继续</button>
              ) : null}
              <span className="pp-faint">单项目累计上限 {compactTokens(maxBudget)}</span>
            </>
          ) : backfill.pausedReason === "failures" ? (
            <>
              <button className="text-button primary-button" disabled={busy} onClick={onResume} type="button">重试</button>
              {backfill.stuckIid ? <button className="text-button" disabled={busy} onClick={() => onSkip(backfill.stuckIid!)} type="button">跳过 !{backfill.stuckIid} 继续</button> : null}
              <span className="pp-faint">跳过会记审计，被跳过的 MR 不再处理</span>
            </>
          ) : (
            <button className="text-button primary-button" disabled={busy} onClick={onResume} type="button">继续回填</button>
          )}
        </div>
      ) : null}
      {backfill.status === "completed" || backfill.candidatesCreated > 0 ? (
        <div className="pp-backfill-actions">
          {/* The page's rule list predates the candidates this backfill wrote: read it again on the way. */}
          <Link className="text-button" onClick={onOpenQueue} to={`/profile/${projectId}/queue?source=backfill`}>审批队列 · 来自历史回填</Link>
          {maintainer && backfill.status === "completed" ? (
            <button className="text-button" disabled={busy} onClick={onExtend} type="button">
              {busy ? "正在统计更早的 MR…" : "扩展更早历史"}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

type RangePreset = "all" | "1y" | "first_task" | "custom";

function subtractOneYear(iso: string): string {
  const base = new Date(iso);
  if (Number.isNaN(base.getTime())) return new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  return new Date(base.getTime() - 365 * 24 * 60 * 60 * 1000).toISOString();
}

function defaultBudgetForEstimate(estimate: ProfileBackfillEstimate, mode: "initial" | "extend"): number {
  if (mode === "extend") {
    const min = Math.max(PROFILE_BACKFILL_MIN_BUDGET, estimate.existingTokenBudget ?? 0, (estimate.existingTokensUsed ?? 0) + 1);
    return Math.min(estimate.maxBudget, Math.max(min, (estimate.existingTokensUsed ?? 0) + estimate.suggestedBudget));
  }
  return estimate.suggestedBudget;
}

function BackfillConfirmDialog({ initialEstimate, projectId, mode, firstTaskAt, busy, onCancel, onConfirm }: {
  initialEstimate: ProfileBackfillEstimate;
  projectId: string;
  mode: "initial" | "extend";
  firstTaskAt?: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (budget: number, rangeFrom?: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const estimateRequest = useRef(0);
  const [estimate, setEstimate] = useState(initialEstimate);
  const [estimateBusy, setEstimateBusy] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [preset, setPreset] = useState<RangePreset>("all");
  // Before the first daily harvest, the server's upper bound moves with every estimate.
  const yearFrom = subtractOneYear(initialEstimate.rangeTo);
  const [customDate, setCustomDate] = useState(() => yearFrom.slice(0, 10));
  const [budget, setBudget] = useState(() => defaultBudgetForEstimate(estimate, mode));

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return undefined;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => dialog.close();
  }, []);

  const rangeFromForPreset = (nextPreset: RangePreset, dateValue: string): string | undefined => {
    if (nextPreset === "all") return undefined;
    if (nextPreset === "1y") return yearFrom;
    if (nextPreset === "first_task") return firstTaskAt;
    return dateValue ? `${dateValue}T00:00:00.000Z` : undefined;
  };

  const selectPreset = async (nextPreset: RangePreset, date = customDate) => {
    const request = ++estimateRequest.current;
    setPreset(nextPreset);
    setCustomDate(date);
    const rangeFrom = rangeFromForPreset(nextPreset, date);
    if (nextPreset !== "all" && !rangeFrom) {
      setEstimateError("请选择起始日期");
      setEstimateBusy(false);
      return;
    }
    setEstimateError(null);
    setEstimateBusy(true);
    try {
      const next = await estimateProfileBackfill(projectId, { rangeFrom, ...(mode === "extend" ? { extend: true } : {}) });
      if (request !== estimateRequest.current) return;
      setEstimate(next);
      setBudget(defaultBudgetForEstimate(next, mode));
    } catch (caught) {
      if (request === estimateRequest.current) setEstimateError(caught instanceof ApiError ? caught.message : "无法预估回填范围");
    } finally {
      if (request === estimateRequest.current) setEstimateBusy(false);
    }
  };

  const matchesEstimate = rangeFromForPreset(preset, customDate) === estimate.requestedRangeFrom;
  const minBudget = mode === "extend"
    ? Math.max(PROFILE_BACKFILL_MIN_BUDGET, estimate.existingTokenBudget ?? 0, (estimate.existingTokensUsed ?? 0) + 1)
    : PROFILE_BACKFILL_MIN_BUDGET;
  const share = (count: number) => `${estimate.total > 0 ? (count / estimate.total) * 100 : 0}%`;
  const valid = Number.isInteger(budget) && budget >= minBudget && budget <= estimate.maxBudget;
  return (
    <dialog aria-labelledby="pp-backfill-title" className="pp-dialog pp-dialog-wide" onCancel={(event) => { event.preventDefault(); onCancel(); }} ref={ref}>
      <h2 id="pp-backfill-title">{mode === "extend" ? "扩展更早历史评审" : "回填全部历史评审"}</h2>
      <dl className="pp-est">
        <dt>起始范围</dt>
        <dd>
          <div className="pp-chips" role="group" aria-label="回填起始时间">
            <button className={preset === "all" ? "on" : ""} disabled={estimateBusy} onClick={() => selectPreset("all")} type="button">全部历史</button>
            <button className={preset === "1y" ? "on" : ""} disabled={estimateBusy} onClick={() => selectPreset("1y")} type="button">{mode === "extend" ? "再往前 1 年" : "最近 1 年"}</button>
            {mode === "initial" && firstTaskAt ? (
              <button className={preset === "first_task" ? "on" : ""} disabled={estimateBusy} onClick={() => selectPreset("first_task")} type="button">自接入以来</button>
            ) : null}
            <button className={preset === "custom" ? "on" : ""} disabled={estimateBusy} onClick={() => selectPreset("custom")} type="button">自定义日期</button>
          </div>
          {preset === "custom" ? (
            <div className="pp-backfill-actions" style={{ marginTop: 6 }}>
              <input
                aria-label="自定义起始日期"
                max={day(estimate.rangeTo)}
                onChange={(event) => void selectPreset("custom", event.target.value)}
                type="date"
                value={customDate}
              />
              <span className="pp-faint">早于 {day(estimate.rangeTo)}</span>
            </div>
          ) : null}
          {estimateError ? <div style={{ marginTop: 6 }}><InlineNotice tone="error">{estimateError}</InlineNotice></div> : null}
        </dd>
        <dt>覆盖区间</dt>
        <dd>
          {estimateBusy ? (
            <span className="pp-faint">正在重新统计范围内的 MR…</span>
          ) : (
            <>
              {day(estimate.rangeFrom)} ~ {day(estimate.rangeTo)}（{mode === "extend" ? "已有回填起点" : "日常收集开始处"}）<br />
              <span className="pp-faint">
                {mode === "extend" ? "仅统计早于已有回填且未处理过的 MR，与已有回填不重叠" : "之后结束的 MR 由日常收集处理，两边不重叠"}
              </span>
              {estimate.cappedFrom ? <><br /><span className="pp-tone-danger">超过 5 000 个 MR，本次回填 {day(estimate.cappedFrom)} 之后结束的最近 5 000 个（完成后可继续往前扩展）</span></> : null}
              {estimate.listingTruncated ? <><br /><span className="pp-tone-danger">仓库历史 MR 非常多，已按最近更新倒序扫描上限范围内的 MR</span></> : null}
              {estimate.reviewTasksRetainedFrom ? (
                <><br /><span className="pp-tone-danger">
                  {day(estimate.reviewTasksRetainedFrom)} 之前的 bot 评审任务记录已按任务保留策略清理：这部分 MR 只能从人工评论与修复对比提炼候选，无法判定 bot 意见的采纳结局
                </span></>
              ) : null}
            </>
          )}
        </dd>
        <dt>已结束的 MR</dt>
        <dd>
          <b>{estimate.total}</b> 个
          <div className="pp-mix" aria-hidden="true">
            <i style={{ width: share(estimate.reviewed), background: "var(--accent-strong)" }} />
            <i style={{ width: share(estimate.withNotes), background: "var(--ok-fg)" }} />
            <i style={{ width: share(estimate.empty), background: "var(--text-faint)", opacity: 0.5 }} />
          </div>
          <div className="pp-mix-legend">
            <span><i style={{ background: "var(--accent-strong)" }} />bot 评审过 {estimate.reviewed}</span>
            <span><i style={{ background: "var(--ok-fg)" }} />只有人工评论 {estimate.withNotes}</span>
            <span><i style={{ background: "var(--text-faint)", opacity: 0.5 }} />无评论 {estimate.empty}（跳过，不花 token）</span>
          </div>
        </dd>
        <dt>预估 token</dt>
        <dd>
          <b>{compactTokens(estimate.estimatedTokens.low)} – {compactTokens(estimate.estimatedTokens.high)}</b>，约 {estimate.estimatedBatches} 批<br />
          <span className="pp-faint">
            {estimate.perMergeRequestSource === "history" ? "按本项目近期收集的均值" : "本项目收集记录不足，按默认值"}（每个有内容的 MR ≈ {compactTokens(estimate.perMergeRequestTokens)}）估算
          </span>
        </dd>
        <dt>{mode === "extend" ? "累计回填预算" : "回填预算"}</dt>
        <dd>
          <input
            aria-label="回填预算（token）"
            max={estimate.maxBudget}
            min={minBudget}
            onChange={(event) => setBudget(Math.round(Number(event.target.value) || 0))}
            step={100_000}
            type="number"
            value={budget}
          /> token<br />
          <span className="pp-faint">
            {mode === "extend"
              ? `已用 ${compactTokens(estimate.existingTokensUsed ?? 0)} / 当前预算 ${compactTokens(estimate.existingTokenBudget ?? 0)}；可设范围 ${compactTokens(minBudget)} – ${compactTokens(estimate.maxBudget)}`
              : `独立于月度额度；${compactTokens(PROFILE_BACKFILL_MIN_BUDGET)} – ${compactTokens(estimate.maxBudget)}`}
          </span>
        </dd>
      </dl>
      <ul className="pp-est-notes">
        <li>bot 历史意见的认可 / 否决 / 忽略结局直接写入，不花 token；只有 90 天内结束的 MR 会影响误报率。</li>
        <li>人工评审评论及评论后的修复对比会提炼为候选规则进入审批队列，<b>不会自动通过</b>，需要 Maintainer 确认。</li>
        <li>分批执行，可随时暂停和继续；预算只在批次之间检查，最多超出一批；完成后还可继续往前扩展更早历史。</li>
      </ul>
      <div className="pp-dialog-actions">
        <button className="text-button" onClick={onCancel} ref={cancelRef} type="button">取消</button>
        <button
          className="text-button primary-button"
          disabled={busy || estimateBusy || estimateError !== null || !matchesEstimate || !valid || estimate.total === 0}
          onClick={() => onConfirm(budget, estimate.requestedRangeFrom)}
          type="button"
        >
          {mode === "extend" ? "开始扩展回填" : "开始回填"}
        </button>
      </div>
    </dialog>
  );
}
