import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { NormalizedUnit, ReviewGroup, ReviewViewResponse } from "@ci-agent/shared";

import { useSystemLocale } from "../../system-locale.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { useEffect, useState } from "react";

import { elapsedText, estimateText, formatTime, openTriggerText, shortId, taskUrl, type ControlState } from "./model.ts";
import { generationDisplay } from "./navigation.ts";

function TaskLink({ id }: { id: string }) {
  return (
    <a href={taskUrl(id)} rel="noopener noreferrer" target="_blank">
      {shortId(id)}
      <Icon name="external" />
    </a>
  );
}

function StateShell({
  eyebrow,
  glyph,
  glyphTone,
  title,
  description,
  children,
}: {
  eyebrow: ReactNode;
  glyph: IconName;
  glyphTone?: string;
  title: string;
  description: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="rv-state-page">
      <div className="rv-eyebrow">{eyebrow}</div>
      <div className={glyphTone ? `rv-state-glyph ${glyphTone}` : "rv-state-glyph"}>
        <Icon name={glyph} />
      </div>
      <h1>{title}</h1>
      <p className="rv-state-desc">{description}</p>
      {children}
    </section>
  );
}

function TaskList({ response, withStart }: { response: ReviewViewResponse; withStart?: boolean }) {
  const { view } = response;
  // The view task's own start: a row created long before its first open, or a task still queued, has none to show.
  const startedAt = withStart ? response.generationInfo?.startedAt : undefined;
  return (
    <div className="rv-task-list">
      <div>
        <span className="rv-muted">review 任务</span>
        <TaskLink id={view.reviewTaskId} />
      </div>
      {view.viewTaskId ? (
        <div>
          <span className="rv-muted">视图任务</span>
          <TaskLink id={view.viewTaskId} />
        </div>
      ) : null}
      {startedAt ? (
        <div>
          <span className="rv-muted">开始时间</span>
          <span>{formatTime(startedAt, true)}</span>
        </div>
      ) : null}
    </div>
  );
}

function RegenerateAction({ state, busy, onRegenerate }: { state: ControlState; busy: boolean; onRegenerate: () => void }) {
  return (
    <div className="rv-state-actions">
      <button className="rv-btn rv-primary" disabled={!state.enabled || busy} onClick={onRegenerate} type="button">
        <Icon name="refresh" />
        {busy ? "正在提交…" : "重新生成"}
      </button>
      <p>{state.enabled ? "需要 Developer 权限 · 将冷启动，不续接会话" : state.reason}</p>
    </div>
  );
}

function eyebrowFor(response: ReviewViewResponse): string {
  return `MR !${response.view.mergeRequestIid} · 审查视图`;
}

/**
 * GENERATING without content yet. A view organized in one round shows the v3
 * steps; a batched one (§13.2) shows the planning screen, then「整理中 ·
 * 已完成 n/m 组」with every planned group's status (§13.8-2). Once the first
 * group is published (§17.1) the page shows the workspace instead.
 */
/**
 * §20.6: who started an open-triggered generation, the queue state and the
 * estimate with the elapsed time. Ticks every second while shown; nothing
 * when the view was generated right after its review.
 */
function OpenTriggerBlock({ response }: { response: ReviewViewResponse }) {
  const [now, setNow] = useState(() => Date.now());
  const info = response.generationInfo;
  useEffect(() => {
    if (!info?.estimate) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [info?.estimate]);
  const trigger = openTriggerText(response);
  const estimate = estimateText(response, now);
  if (!trigger && !estimate) return null;
  const elapsed = elapsedText(info?.startedAt, now);
  return (
    <div className="rv-open-trigger" data-testid="review-view-open-trigger">
      {trigger ? (
        <div className={trigger.startsWith("由你") ? "rv-open-trigger-who rv-self" : "rv-open-trigger-who"}>
          <Icon name="info" />
          <span>{trigger}</span>
        </div>
      ) : null}
      {info?.queued ? <p className="rv-open-trigger-queue">排队中：前面的任务完成后开始，页面会自动刷新。</p> : null}
      {estimate ? (
        <p className="rv-open-trigger-eta">
          <strong>{estimate}</strong>
          <span className="rv-muted">
            {info?.estimate?.basis === "history" ? `按本部署近 30 天 ${info.estimate.samples} 个视图的耗时估算` : "按变更行数粗估"}
            {elapsed ? ` · ${elapsed}` : ""}
          </span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * §20.5 / §20.6: a view waiting for its first open. The page starts it on
 * load when this reader may; otherwise it says why it will not be generated.
 */
export function DeferredPage({
  response,
  startFailure = null,
  starting = false,
  onRetryStart,
}: {
  response: ReviewViewResponse;
  /** The start request failed, or never showed up on the row: why, with a retry. */
  startFailure?: string | null;
  starting?: boolean;
  onRetryStart?: () => void;
}) {
  const deferred = response.generationInfo?.deferred;
  if (!deferred || deferred.canStart) {
    return (
      <StateShell
        description="本项目设置为「打开时生成」：视图在第一次有人打开时才开始整理。review 评论已经发在 MR 上，不必等这里。"
        eyebrow={`${eyebrowFor(response)} · 打开时生成`}
        glyph={startFailure ? "info" : "layers"}
        {...(startFailure ? { glyphTone: "rv-warn" } : {})}
        title={startFailure ? "审查视图还没有开始生成" : "正在开始生成审查视图"}
      >
        <TaskList response={response} />
        {startFailure && onRetryStart ? (
          <>
            <p className="rv-muted" role="alert">{startFailure}</p>
            <div className="rv-state-actions">
              <button className="rv-btn rv-primary" disabled={starting} onClick={onRetryStart} type="button">
                {starting ? "正在请求…" : "重新开始生成"}
              </button>
            </div>
          </>
        ) : null}
      </StateShell>
    );
  }
  return (
    <StateShell
      description={deferred.reason ?? "这个视图暂时不会生成。"}
      eyebrow={`${eyebrowFor(response)} · 打开时生成`}
      glyph="info"
      glyphTone="rv-warn"
      title={deferred.blocked === "disabled" ? "审查视图已关闭，未生成" : "审查视图尚未生成"}
    >
      <TaskList response={response} />
      {response.mergeRequest.webUrl ? (
        <div className="rv-state-actions">
          <a className="rv-btn" href={response.mergeRequest.webUrl} rel="noopener noreferrer" target="_blank">
            在 GitLab 查看 MR <Icon name="external" />
          </a>
        </div>
      ) : null}
    </StateShell>
  );
}

export function GeneratingPage({ response }: { response: ReviewViewResponse }) {
  const display = generationDisplay(response.view.progress);
  if (display.phase === "single") {
    return (
      <StateShell description={display.description} eyebrow={eyebrowFor(response)} glyph="layers" title={display.title}>
        <OpenTriggerBlock response={response} />
        <TaskList response={response} withStart />
        <div aria-label="生成步骤" className="rv-generation-steps">
          <span>
            <i />
            计算变更快照
          </span>
          <span>
            <i />
            组织语义单元
          </span>
          <span>
            <i />
            核实证据
          </span>
        </div>
        <div aria-hidden="true" className="rv-skeleton-area">
          <div className="rv-skeleton" style={{ width: "61%" }} />
          <div className="rv-skeleton" style={{ width: "83%" }} />
          <div className="rv-skeleton-box">
            <div className="rv-skeleton" style={{ width: "38%", marginBottom: 21 }} />
            <div className="rv-skeleton" style={{ width: "80%", marginBottom: 12 }} />
            <div className="rv-skeleton" style={{ width: "65%" }} />
          </div>
        </div>
      </StateShell>
    );
  }
  const planning = display.phase === "plan";
  return (
    <StateShell description={display.description} eyebrow={`${eyebrowFor(response)} · 分批生成`} glyph="layers" title={display.title}>
      <OpenTriggerBlock response={response} />
      <ol aria-label="生成阶段" className="rv-generation-phase">
        <li aria-current={planning ? "step" : undefined}>规划轮</li>
        <li aria-current={planning ? undefined : "step"}>单元轮</li>
      </ol>
      <div
        aria-label="整理进度"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={display.percent ?? 0}
        className="rv-generation-progress"
        role="progressbar"
      >
        <i style={{ width: `${display.percent ?? 0}%` }} />
      </div>
      <p className="rv-generation-caption">每组整理完成后即可阅读，不必等全部完成。生成文件不参与整理。页面会自动刷新。</p>
      <section aria-live="polite" className="rv-generation-list">
        {planning ? (
          <>
            <div className="rv-planning-done">
              <Icon name="layers" />
              分组规划进行中…
            </div>
            <div aria-hidden="true" className="rv-lazy-body">
              <div className="rv-skeleton" />
              <div className="rv-skeleton" />
            </div>
          </>
        ) : (
          <>
            <div className="rv-planning-done">
              <Icon name="check" />
              分组规划完成
            </div>
            {display.rows.map((row, position) => (
              <div className={`rv-generation-row rv-${row.status}`} key={row.groupId}>
                <span className="rv-number-step">{row.status === "done" ? <Icon name="check" /> : row.status === "failed" ? <Icon name="warning" /> : position + 1}</span>
                <span>{row.title}</span>
                <span className="rv-step-state">{row.label}</span>
              </div>
            ))}
          </>
        )}
      </section>
      <TaskList response={response} withStart />
    </StateShell>
  );
}

export function FailedPage({
  response,
  regenerate,
  busy,
  onRegenerate,
}: {
  response: ReviewViewResponse;
  regenerate: ControlState;
  busy: boolean;
  onRegenerate: () => void;
}) {
  const fatal = response.validation?.fatal ?? [];
  return (
    <StateShell
      description="服务端校验发现无法自动修正的问题。本次生成未发布，原有 review 评论仍然保留。"
      eyebrow={eyebrowFor(response)}
      glyph="warning"
      glyphTone="rv-danger"
      title="审查视图生成失败"
    >
      {fatal.length > 0 ? (
        fatal.map((issue, position) => (
          <section className="rv-fatal-card" key={`${issue.rule}-${position}`}>
            <div className="rv-fatal-top">
              <code className="rv-danger">{issue.rule}</code>
              <code className="rv-faint">{issue.path}</code>
            </div>
            <p>{issue.message}</p>
          </section>
        ))
      ) : (
        <section className="rv-fatal-card">
          <p>{response.view.statusReason ?? "服务端没有记录失败原因，请查看视图任务日志。"}</p>
        </section>
      )}
      <TaskList response={response} />
      <RegenerateAction busy={busy} onRegenerate={onRegenerate} state={regenerate} />
    </StateShell>
  );
}

export function SkippedPage({ response }: { response: ReviewViewResponse }) {
  return (
    <StateShell
      description="这次变更超出了审查视图的规模上限，没有生成视图。MR 上的 review 评论照常发布。"
      eyebrow={eyebrowFor(response)}
      glyph="info"
      title="未生成审查视图"
    >
      <section className="rv-fatal-card">
        <p>{response.view.statusReason ?? "超出规模阈值"}</p>
      </section>
      <TaskList response={response} />
    </StateShell>
  );
}

/** SUPERSEDED or CLOSED before any content was produced (V9 stale, or closed mid-generation). */
export function NoContentPage({ response, newerId }: { response: ReviewViewResponse; newerId?: string }) {
  const closed = response.view.status === "CLOSED";
  // §20.6: no task ever ran for it — it waited for an open (on_open) that never came.
  const neverGenerated = !response.view.viewTaskId;
  const verb = response.mergeRequest.state === "merged" ? "合并" : "关闭";
  return (
    <StateShell
      description={
        neverGenerated
          ? closed
            ? `本项目设置为「打开时生成」，MR ${verb}前没有人打开过这个视图，所以没有生成；MR 结束后不再生成。review 评论仍在 MR 上。`
            : "这个版本的视图还没被打开，MR 就有了新的提交；旧版本不再生成视图。"
          : closed
          ? `MR 已${verb}，视图在生成完成前被终止。此链接将于 ${formatTime(response.expiresAt, false)} 失效。`
          : "生成期间 MR 有了新的提交，这一版视图已过期，没有内容。"
      }
      eyebrow={eyebrowFor(response)}
      glyph={closed ? "lock" : "branch"}
      title={
        neverGenerated
          ? closed ? `MR 已${verb}，视图未生成` : "此版本在生成前已被新提交取代"
          : closed ? "MR 已结束，视图未生成完成" : "这一版视图已过期"
      }
    >
      <TaskList response={response} />
      {newerId ? (
        <div className="rv-state-actions">
          <a className="rv-btn rv-primary" href={`/reviews/${encodeURIComponent(newerId)}`}>
            {neverGenerated ? "打开最新版本" : "查看更新的视图"} <Icon name="arrow" />
          </a>
        </div>
      ) : null}
    </StateShell>
  );
}

export function ExpiredPage() {
  return (
    <section className="rv-state-page">
      <div className="rv-eyebrow">审查视图 · 保留期结束</div>
      <div className="rv-expired-number">404</div>
      <h1>视图已过期删除</h1>
      <p className="rv-state-desc">
        MR 生命周期结束后，审查视图会保留一段时间（默认 30 天）。到期后，视图内容与个人已看状态一并删除。已发布在 MR 上的审查讨论不受影响。
      </p>
      <div className="rv-state-actions">
        <a className="rv-btn" href="/tasks">
          返回控制台
          <Icon name="arrow" />
        </a>
      </div>
    </section>
  );
}

export function LoginPage() {
  const { text } = useSystemLocale();
  const returnTo = encodeURIComponent(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  return (
    <section className="rv-state-page rv-login-page">
      <div className="rv-eyebrow">{text("审查视图", "Review view")}</div>
      <div className="rv-state-glyph">
        <Icon name="lock" />
      </div>
      <h1>{text("使用 GitLab 登录", "Sign in with GitLab")}</h1>
      <p className="rv-state-desc">{text("查看审查视图需要对该项目有 Reporter 及以上权限。",
        "Viewing this review requires Reporter access or higher in the GitLab project.")}</p>
      <div className="rv-state-actions">
        <a className="rv-btn rv-primary" href={`/api/auth/gitlab/start?returnTo=${returnTo}`}>
          {text("使用 GitLab 登录", "Sign in with GitLab")}
        </a>
      </div>
    </section>
  );
}

export function ErrorPage({ message, onRetry, restricted = false }: { message: string; onRetry: () => void; restricted?: boolean }) {
  const { text } = useSystemLocale();
  return (
    <section className="rv-state-page">
      <div className="rv-eyebrow">{text("审查视图", "Review view")}</div>
      <div className="rv-state-glyph rv-danger">
        <Icon name="warning" />
      </div>
      <h1>{restricted
        ? text("无权查看审查视图", "You cannot access this review view")
        : text("审查视图加载失败", "Could not load the review view")}</h1>
      <p className="rv-state-desc">{restricted
        ? text("查看审查视图需要对该项目有 Reporter 及以上权限。",
          "Viewing this review requires Reporter access or higher in the GitLab project.")
        : message}</p>
      <div className="rv-state-actions">
        <button className="rv-btn" onClick={onRetry} type="button">
          <Icon name="refresh" />
          {text("重试", "Retry")}
        </button>
      </div>
    </section>
  );
}

export function LoadingPage() {
  return (
    <section aria-busy="true" className="rv-state-page">
      <div className="rv-eyebrow">审查视图</div>
      <div className="rv-skeleton-area" aria-hidden="true">
        <div className="rv-skeleton" style={{ width: "40%", height: 24 }} />
        <div className="rv-skeleton" style={{ width: "83%" }} />
        <div className="rv-skeleton-box" />
      </div>
      <p className="rv-sr-only">正在加载审查视图…</p>
    </section>
  );
}

/**
 * §17.1: the unit route names a group that is not organized yet. Nothing to
 * read but its raw diff; once the group finishes, the route moves on to its
 * first unit by itself. A view that stopped without the group says so.
 */
export function PlaceholderGroupPage({
  unit,
  group,
  label,
  generating,
  diffSearch,
  fileCount,
}: {
  unit: NormalizedUnit;
  group: ReviewGroup | undefined;
  label: string;
  generating: boolean;
  diffSearch: string;
  fileCount: number;
}) {
  const title = group?.title ?? unit.title;
  return (
    <StateShell
      description={
        generating
          ? "这一组还在整理中，完成后自动出现。在那之前可以在文件视图里看它的原始 diff，勾选的「已看」会保留。"
          : "视图在这一组整理完之前就结束了，它没有单元可看。可以在文件视图里看它的原始 diff。"
      }
      eyebrow={
        <>
          <Icon name="layers" />
          分组 · {title}
          <span className="rv-mini-badge">{label}</span>
        </>
      }
      glyph="layers"
      title={generating ? `「${title}」还在整理中` : `「${title}」没有整理完`}
    >
      <p className="rv-muted rv-small">
        {unit.hunkCount} 个 hunk · {fileCount} 个文件
      </p>
      <div className="rv-state-actions">
        <Link className="rv-btn rv-ghost" to={diffSearch}>
          <Icon name="file" />
          在文件视图查看原始 diff
        </Link>
      </div>
    </StateShell>
  );
}
