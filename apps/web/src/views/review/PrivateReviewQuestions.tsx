import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { questionCitationTarget, questionCitations, type DiffFile } from "@ci-agent/shared";
import { EvidenceCodeDialog, EvidenceHoverLayer, type EvidenceSourceBackend } from "./EvidenceCode.tsx";
import { StickToBottom as Conversation, type StickToBottomContext } from "use-stick-to-bottom";
import { MessagesSquare, PanelLeft, PanelRight, Paperclip, Reply, Sparkles, SquarePen, X } from "lucide-react";
import { Attachment, AttachmentAction, AttachmentGroup, AttachmentMedia, AttachmentTitle } from "../../components/ui/attachment.tsx";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "../../components/ui/input-group.tsx";
import { Markdown } from "../../components/ai-elements/markdown.tsx";
import { CopyPathButton } from "./CopyButton.tsx";
import { ApiError } from "../../api.ts";
import { ModelRetryHint } from "../ModelRetryHint.tsx";
import type { ChatTarget } from "./question-jump.ts";
import { Icon } from "./icons.tsx";
import { hunkRange } from "./fold.ts";
import { filePath } from "./model.ts";
import {
  cancelPrivateQuestion, matchesPrivateQuestion, pastePrivateImages, postPrivateQuestion, questionAccessLost,
  readQuestionSource, questionAnchorLabel, questionAttempt, questionInProgress, readQuestionHistory, recoverQuestionSelections,
  sameQuestionRevision, setQuestionVisibility, steerPrivateQuestion, type QuestionVisibility, type PrivateImage, type QuestionAttempt, type QuestionReference,
  type QuestionRevision, type QuestionSelection, type ReviewQuestion,
} from "./private-questions.ts";

type PrivateRow = ReviewQuestion & { hadControl?: boolean };
type HistoryPosition = { query: string; offset: number; anchor?: string };
const pageSize = 12;
const latest: HistoryPosition = { query: "", offset: 0 };

const suggestions = ["概括这次修改和影响范围", "哪些改动最容易引入回归？", "有哪些值得补充的测试？"];
const labels = { PENDING: "等待处理", RUNNING: "正在回答", COMPLETED: "已回答", FAILED: "提问失败，请稍后重试", CANCELLED: "已取消" };

function canContinue(row: ReviewQuestion) {
  return !row.readOnly && row.canFollowUp === true && row.status !== "FAILED";
}

function questionStatus({ status, waitingReason, admissionFailed, failureReason, loginLabel, rateLimitRetryAt }: PrivateRow, archived: boolean) {
  if (archived && (status === "RUNNING" || status === "PENDING")) return "旧版未完成";
  if (archived && status === "FAILED") return "提问失败";
  if (status === "PENDING" && waitingReason === "project_capacity") return "等待项目并发名额";
  if (status !== "FAILED") return labels[status];
  if (admissionFailed) return "未能启动，请检查权限和版本后重试";
  if (failureReason === "timeout") return "回答超时，请稍后重试";
  if (failureReason === "model_auth") return loginLabel
    ? `Codex 授权未通过，请核对「${loginLabel}」，授权失效时重新登录`
    : "Codex 授权未通过，请凭证所有者核对账号并重新登录";
  if (failureReason === "model_access") return "当前凭证无权使用该模型，请在项目设置中检查 Codex 凭证的模型权限";
  if (failureReason === "model_key") return "模型 API Key 验证失败，请凭证所有者核对密钥";
  if (failureReason === "model_limit") return rateLimitRetryAt ? <ModelRetryHint retryAt={rateLimitRetryAt} /> : "模型请求已限流，请稍后重试";
  if (failureReason === "model_http") return "模型服务返回错误，请稍后重试";
  return labels.FAILED;
}

export function PrivateReviewQuestions({ backend, projectUrl, viewer, viewId, revision, archived, readOnly, open, denied, onAccessLost, onReload, items, onJump, onJumpFile, onRemove, onRestore, onSent, files, onOpen, onClose }: {
  backend?: EvidenceSourceBackend;
  projectUrl?: string;
  viewer?: string;
  viewId: string;
  revision: QuestionRevision | null;
  archived: boolean;
  readOnly?: boolean;
  open: boolean;
  denied: boolean;
  onAccessLost: () => void;
  onReload: () => void;
  items: QuestionReference[];
  onJump: (item: ChatTarget, fromAnswer?: boolean) => void;
  onJumpFile: (fileId: string, hunkId?: string) => void;
  onRemove: (index: number) => void;
  onRestore: (items: QuestionReference[]) => void;
  onSent: (sent: readonly QuestionReference[]) => void;
  files: ReadonlyMap<string, DiffFile>;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [left, setLeft] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDialogElement>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const opened = useRef(false);
  const conversation = useRef<StickToBottomContext>(null);
  const [preview, setPreview] = useState<PrivateImage | null>(null);
  const [text, setText] = useState("");
  const [questions, setQuestions] = useState<PrivateRow[]>([]);
  const [history, setHistory] = useState(latest);
  const [hasMore, setHasMore] = useState(false);
  const checkpoint = useRef<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const available = Boolean(revision) && !denied && !hidden;
  const [canAskReview, setCanAskReview] = useState(false);
  const [images, setImages] = useState<PrivateImage[]>([]);
  const [reading, setReading] = useState(false);
  const [loadError, setLoadError] = useState<"retrying" | "stopped" | "stale" | null>(null);
  const verified = available && loaded && (!loadError || !questions.some(row => row.readOnly));
  const [error, setError] = useState("");
  const [staleRevision, setStaleRevision] = useState<QuestionRevision | null>(null);
  const [draftVisibility, setDraftVisibility] = useState<QuestionVisibility>("private");
  const [visibilityError, setVisibilityError] = useState("");
  const [posting, setBusy] = useState(false);
  const busy = posting || reading;
  const [submitted, setSubmitted] = useState<string | null>(null);
  const attempt = useRef<QuestionAttempt | null>(null);
  // Only the first authorized read chooses a conversation. null keeps a new draft independent across polls.
  const [replyId, setReplyId] = useState<string | null>();
  const [quoted, setQuoted] = useState(false);
  const [queuedFor, setQueuedFor] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const stopped = useRef(new Set<string>());
  const matches = useMemo(() => questions.filter(row => matchesPrivateQuestion(row, history.query)), [questions, history.query]);
  const anchored = history.anchor ? matches.findIndex(row => row.id === history.anchor) : -1;
  const offset = anchored < 0 ? history.offset : anchored;
  const missingAnchor = Boolean(history.anchor && anchored < 0);
  const page = useMemo(() => missingAnchor ? [] : matches.slice(offset, offset + pageSize).reverse(), [matches, missingAnchor, offset]);
  const citations = useMemo(() => new Map(page.flatMap(row => row.answer ? questionCitations(row.id, row.answer) : [])
    .map(item => [item.id, item])), [page]);
  // History polling replaces the map. Keep the open source window and its expanded lines.
  const currentCitations = useRef(citations);
  currentCitations.current = citations;
  const [sourceId, setSourceId] = useState("");
  const sources = useMemo<EvidenceSourceBackend | undefined>(() => backend && {
    ...backend, question: new Map(),
    evidenceSource: async (id, range) => {
      const citation = currentCitations.current.get(id);
      if (!citation) throw new Error("引用已不可用");
      try {
        return await readQuestionSource(viewId, citation, viewer, range);
      } catch (error) {
        if (questionAccessLost(error)) {
          setSourceId("");
          setLoaded(false);
          setRefresh(value => value + 1);
        }
        throw error;
      }
    },
  }, [backend, viewId, viewer]);
  useLayoutEffect(() => {
    const cache = sources?.question;
    if (!cache) return;
    if (!open || !verified) cache.clear();
    else for (const id of cache.keys()) if (!citations.has(id)) cache.delete(id);
  }, [sources, open, verified, citations]);
  const source = citations.get(sourceId);
  const origin = useRef("");
  const returnToAnswer = useRef("");
  const openSource = (id: string) => {
    origin.current = id;
    setSourceId(id);
  };
  useEffect(() => {
    if (!verified || !source) setSourceId("");
  }, [verified, source]);
  const seeking = hasMore && (matches.length <= offset + pageSize || missingAnchor);
  const requested = useRef({ query: "", minimum: pageSize + 1, through: [] as string[], resumeOwn: false });
  useLayoutEffect(() => {
    requested.current = { query: history.query, minimum: offset + pageSize + 1, resumeOwn: replyId === undefined && !archived && !readOnly,
      through: [history.anchor, replyId, submitted].filter((id): id is string => Boolean(id)) };
  }, [history, offset, replyId, submitted, archived, readOnly]);
  useEffect(() => {
    if (!verified || !seeking || loadError) return;
    const timer = window.setTimeout(() => setRefresh(value => value + 1), history.query ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [verified, seeking, loadError, history, offset]);
  const browse = (position: HistoryPosition) => {
    setHistory(position);
    requestAnimationFrame(() => void conversation.current?.scrollToBottom());
  };
  const move = (start: number) => browse({ query: history.query, offset: start, anchor: matches[start]?.id });
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const reply = questions.find(row => row.id === replyId && canContinue(row));
  const active = reply?.status === "PENDING" || reply?.status === "RUNNING";
  const steer = reply?.status === "RUNNING" && reply.canSteer === true && !items.length && !images.length;
  // Once a running turn offered live steering, a transient capability loss
  // must never turn Enter into cancellation. Stopping is still explicit.
  const awaitingControl = active && reply?.hadControl && !reply.canSteer && !items.length && !images.length;
  const explicitReply = Boolean(replyId && quoted);
  const visibility = replyId ? reply?.visibility ?? "private" : draftVisibility;
  const selection = archived || readOnly ? null : items[0] ?? (replyId || canAskReview || images.length ? revision : null);
  const selectionKey = JSON.stringify([items, replyId, visibility]);
  const references = items.map(item => {
    if (!("anchor" in item)) {
      if (item.hunkId) return item.label + "\n引用整个变更块，包含修改前后的代码。";
      const file = files.get(item.fileId);
      const paths = file?.oldPath && file.newPath && file.oldPath !== file.newPath
        ? file.oldPath + " → " + file.newPath : item.label;
      return paths + "\n引用本次提交中的文件变更，Agent 可按需读取完整差异和相关文件。";
    }
    const side = item.anchor.side === "old" ? "旧" : "新";
    const columns = item.start ? " 第" + item.start + "列至末行第" + item.end + "列" : "";
    return item.label + " " + side + columns + "\n" + item.excerpt;
  });
  const question = text.trim();
  const lines = items.filter((item): item is QuestionSelection => "anchor" in item);
  const tooLong = items.length > 8 ||
    lines.reduce((total, item) => total + (item.anchor.endLine ?? item.anchor.line) - item.anchor.line + 1, 0) > 100 ||
    new TextEncoder().encode(lines.map(item => item.excerpt).join("")).length > 16 * 1024;
  useEffect(() => {
    // Selection changes are already in the request key. Adding a new
    // reference during a POST must not invalidate that POST's receipt.
    attempt.current = null;
  }, [images]);
  useEffect(() => {
    setError("");
  }, [selectionKey, images]);

  // Recheck the viewer after switching tabs, even when no answer is running.
  useEffect(() => {
    if (!open) return;
    const update = () => setHidden(document.hidden);
    const resume = () => {
      setLoaded(false);
      setRefresh(value => value + 1);
    };
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !available || !revision) {
      setLoaded(false);
      setLoadError(null);
      return;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    let retryDelay = 4000;
    const load = async () => {
      try {
        const { questions: rows, canAskReview, hasMore } = await readQuestionHistory(viewId, revision, controller.signal, viewer, {
          ...requested.current, archived, stopped: stopped.current, through: [...checkpoint.current, ...requested.current.through],
        });
        if (controller.signal.aborted) return;
        for (const row of rows) if (row.status === "CANCELLED") stopped.current.add(row.id);
        const inProgress = archived ? [] : rows.filter(row => questionInProgress(row) && !stopped.current.has(row.id));
        checkpoint.current = rows.length ? [rows[0].id, ...inProgress.map(row => row.id)] : [];
        setHasMore(hasMore);
        setLoaded(true);
        setCanAskReview(canAskReview === true);
        // A poll started before a confirmed stop may still report the old running state.
        setQuestions(previous => {
          const controlled = new Set(previous.filter(row => row.hadControl).map(row => row.id));
          return rows.map(row => ({
            ...row,
            hadControl: row.canSteer === true || controlled.has(row.id),
            ...(stopped.current.has(row.id) && { status: "CANCELLED" as const, answer: null, canSteer: false }),
          }));
        });
        setReplyId(id => {
          if (id === null || archived || readOnly) return null;
          const target = id === undefined ? rows.find(row => !row.readOnly) : rows.find(row => row.id === id);
          if (!target) return id ?? null;
          if (target.status === "FAILED") return target.replyToQuestionId ?? null;
          return canContinue(target) ? target.id : null;
        });
        setLoadError(null);
        retryDelay = 4000;
        if (inProgress.length ||
            (submitted && !rows.some(({ id }) => id === submitted))) timer = window.setTimeout(load, 4000);
        else if (rows.some(row => row.readOnly)) timer = window.setTimeout(load, 15_000);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (questionAccessLost(failure)) return onAccessLost();
        if (failure instanceof ApiError && failure.status < 500 && failure.status !== 429) {
          setLoaded(false);
          setQuestions([]);
          setCanAskReview(false);
          setLoadError(failure.status === 409 ? "stale" : "stopped");
          return;
        }
        if (archived || readOnly) setLoaded(false);
        setLoadError("retrying");
        timer = window.setTimeout(load, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [open, viewer, viewId, revision, archived, readOnly, available, submitted, refresh, onAccessLost]);

  const updateVisibility = async (row: PrivateRow, next: QuestionVisibility) => {
    setBusy(true);
    setVisibilityError("");
    try {
      await setQuestionVisibility(viewId, row.id, next, viewer);
      if (!mounted.current) return;
      setQuestions(rows => rows.map(item => (item.conversationId ?? item.id) === (row.conversationId ?? row.id)
        ? { ...item, visibility: next } : item));
    } catch (failure) {
      if (questionAccessLost(failure)) return onAccessLost();
      setVisibilityError("未能确认可见性，请核对会话后重试。");
    } finally {
      setBusy(false);
      setRefresh(value => value + 1);
    }
  };
  const visibilitySelect = (row?: PrivateRow) => (
    <select className="rv-chat-visibility" aria-label={row ? "更改整段会话的可见性" : "新会话可见性"}
      title="适用于整个会话，包括已有问答和后续追问" disabled={busy}
      value={row ? row.visibility ?? "private" : draftVisibility}
      onChange={event => {
        const next = event.target.value === "review" ? "review" : "private";
        if (row) void updateVisibility(row, next);
        else setDraftVisibility(next);
      }}>
      <option value="private">仅你可见</option>
      <option value="review">PR 查看者可见</option>
    </select>
  );

  const focusReply = (id: string | null, visibility: QuestionVisibility = "private") => {
    setDraftVisibility(visibility);
    setQuoted(Boolean(id));
    setReplyId(id);
    requestAnimationFrame(() => panel.current?.querySelector("textarea")?.focus());
  };

  useEffect(() => {
    if (open) {
      opened.current = true;
      if (verified && returnToAnswer.current) {
        const id = returnToAnswer.current;
        returnToAnswer.current = "";
        const frame = requestAnimationFrame(() => {
          const link = panel.current?.querySelector<HTMLElement>(`[data-evidence-id="${CSS.escape(id)}"]`);
          link?.focus({ preventScroll: true });
          link?.scrollIntoView({ block: "center" });
        });
        return () => cancelAnimationFrame(frame);
      }
      const target = panel.current?.querySelector<HTMLElement>("[aria-label='关闭智能问答']");
      (panel.current?.querySelector("textarea") ?? target)?.focus({ preventScroll: true });
    } else if (opened.current) {
      launcher.current?.focus({ preventScroll: true });
    }
  }, [open, verified]);

  const unavailable = selection !== null &&
    (!sameQuestionRevision(selection, revision) || sameQuestionRevision(selection, staleRevision));
  const renderRecovery = (row: PrivateRow) => {
    const parentId = row.replyToQuestionId ?? null;
    const parent = parentId && questions.find(prior => prior.id === parentId && canContinue(prior) &&
      (prior.status === "COMPLETED" || prior.status === "CANCELLED"));
    const restored = revision && recoverQuestionSelections(row, revision, files);
    const canRestore = row.fileIds?.length || row.hunks?.length || row.scope !== "review" || parent || canAskReview;
    if (!restored || row.attachmentCount || (parentId && !parent) || !canRestore) {
      return <div className="rv-discussion-body rv-muted"><small>
        请复制问题后重试。
        {parentId && (parent ? "请在原回答标题栏选择「从这里继续」。" : "原回答暂时无法追问。")}
        {Boolean(row.fileIds?.length || row.hunks?.length) && "请重新添加对应文件或变更块。"}
        {row.scope !== "review" && "请定位代码，重新选择并添加到对话。"}
        {Boolean(row.attachmentCount) && "原图片未保存，请重新添加。"}
      </small></div>;
    }
    const occupied = Boolean(text || items.length || images.length || (explicitReply && replyId !== parentId && replyId !== row.id));
    return <>
      <button type="button" className="rv-btn" disabled={busy || unavailable || occupied} onClick={() => {
        attempt.current = null;
        setError("");
        if (restored.length) onRestore(restored);
        setText(row.question);
        focusReply(parentId, parentId ? "private" : row.visibility);
      }}>重新编辑</button>
      {occupied && <small className="rv-muted"> 请先处理当前草稿或引用。</small>}
    </>;
  };
  const waiting = Boolean(awaitingControl || (replyId && !reply)) || (images.length > 0 && !canAskReview);
  const addImages = async (files: File[]) => {
    if (busy || !canAskReview) return;
    setReading(true);
    setError("");
    try { setImages(await pastePrivateImages(images, files)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "添加图片失败。"); }
    finally { setReading(false); }
  };
  const interrupt = async (id: string) => {
    try {
      await cancelPrivateQuestion(viewId, id, viewer);
      if (!mounted.current) return false;
      stopped.current.add(id);
      setQuestions(rows => rows.map(row => row.id === id ? { ...row, status: "CANCELLED" as const, answer: null, canSteer: false } : row));
      return true;
    } catch (failure) {
      if (!mounted.current) return false;
      if (questionAccessLost(failure)) {
        onAccessLost();
        return false;
      }
      setError(failure instanceof ApiError && failure.status === 409
        ? "回答状态已变化，请核对最新回答后重试。" : "未能确认中断，已保留草稿。");
      return false;
    } finally {
      setRefresh(value => value + 1);
    }
  };
  const stop = async () => {
    if (!reply || !active || busy) return;
    setBusy(true);
    setError("");
    await interrupt(reply.id);
    setBusy(false);
  };
  const send = async () => {
    if (!verified || !selection || unavailable || waiting || busy || tooLong || !question) return;
    const key = JSON.stringify([selectionKey, question]);
    setBusy(true);
    setError("");
    try {
      attempt.current = questionAttempt(attempt.current, key);
      const { id } = attempt.current;
      if (steer && reply) {
        try {
          await steerPrivateQuestion(viewId, reply.id, selection, question, id, viewer);
          setQueuedFor(reply.id);
          setQuoted(false);
          if (attempt.current?.id === id) {
            setText("");
            attempt.current = null;
          }
        } finally {
          setRefresh(value => value + 1);
        }
        return;
      }
      if (reply && active && !await interrupt(reply.id)) return;
      const next = await postPrivateQuestion(viewId, items, question, id, {
        viewer, replyToQuestionId: reply?.id, revision: selection, images, visibility,
      });
      browse(latest);
      setSubmitted(next);
      if (items.length) onSent(items);
      if (attempt.current?.id === id) {
        setText("");
        attempt.current = null;
        setPreview(null);
        setImages([]);
        setDraftVisibility("private");
        setQuoted(false);
        setReplyId(next);
      }
    } catch (failure) {
      if (!mounted.current) return;
      if (questionAccessLost(failure)) return onAccessLost();
      if (failure instanceof ApiError && failure.reason === "review_view_stale") setStaleRevision(selection);
      else if (failure instanceof ApiError && failure.reason === "review_view_question_changed" && !steer) {
        setError("会话已变化，请核对可见性后重新发送。");
        setRefresh(value => value + 1);
      }
      else if (steer) setError(failure instanceof ApiError && failure.status === 409
        ? "本轮暂不接受引导，已保留草稿。请核对回答状态。"
        : "未确认引导是否送达，已保留草稿。请先核对回答，系统不会自动重发。");
      else setError(failure instanceof ApiError && failure.status === 422
        ? "无法提交。请检查当前引用、追问关联和项目的 Codex 凭证后重试。" : "提交失败，已保留草稿，请重试。");
    } finally {
      setBusy(false);
    }
  };

  useLayoutEffect(() => {
    const node = panel.current ?? launcher.current;
    const workspace = node?.closest(".rv-workspace");
    if (!node || !workspace) return;
    const adjust = () => {
      let bottom = 20;
      const bounds = node.getBoundingClientRect();
      for (const dock of workspace.querySelectorAll(".rv-action-dock")) {
        const area = dock.getBoundingClientRect();
        if (area.width && area.left < bounds.right + 8 && area.right > bounds.left - 8) {
          bottom = Math.max(bottom, Math.ceil(innerHeight - area.top) + 8);
        }
      }
      node.style.bottom = bottom + "px";
      if (open) node.style.maxHeight = "calc(100dvh - " + (bottom + 76) + "px)";
    };
    const observer = new ResizeObserver(adjust);
    observer.observe(node);
    observer.observe(workspace);
    for (const dock of workspace.querySelectorAll(".rv-action-dock")) observer.observe(dock);
    window.addEventListener("resize", adjust);
    adjust();
    return () => { observer.disconnect(); window.removeEventListener("resize", adjust); };
  }, [left, open]);

  const count = items.length + images.length;
  if (!open) return (
    <button className="rv-btn rv-primary rv-chat-launcher" aria-haspopup="dialog" data-left={left}
      type="button" ref={launcher} onClick={onOpen}>
      <MessagesSquare size={17} aria-hidden="true" />智能问答{count > 0 && <span aria-live="polite">{count}</span>}
    </button>
  );

  return (
    <>
    <dialog open aria-label="智能问答" className="rv-question-dialog" ref={panel} data-left={left}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (preview) return setPreview(null);
          const expanded = panel.current?.querySelector<HTMLDetailsElement>(".rv-chat-ref details[open]");
          if (expanded) { expanded.open = false; return; }
          if (history.query) { event.preventDefault(); browse(latest); return; }
          onClose();
        }
      }}>
        <div className="rv-dialog-head">
          <div className="rv-chat-heading">
            <MessagesSquare size={19} aria-hidden="true" />
            <div><h2>智能问答</h2><small>{archived ? "旧版本 · 只读" : "当前 PR · " + (readOnly ? "只读" : verified && active ? questionStatus(reply, archived) : "全部变更")}</small></div>
          </div>
          {verified && !archived && !readOnly && <button className="rv-btn" type="button" disabled={busy || unavailable || !replyId}
            onClick={() => { focusReply(null); browse(latest); }}>
            <SquarePen size={14} aria-hidden="true" />新对话
          </button>}
          <button className="rv-icon-btn" onClick={() => setLeft(!left)} type="button"
            title={left ? "移至右侧" : "移至左侧"} aria-label={left ? "移至右侧" : "移至左侧"}>
            {left ? <PanelRight size={16} /> : <PanelLeft size={16} />}
          </button>
          <button aria-label="关闭智能问答" className="rv-icon-btn" onClick={onClose} type="button">
            <span aria-hidden="true">−</span>
          </button>
        </div>
        {verified && archived && revision && <div className="rv-chat-privacy" role="status">
          已有新提交，引用仍定位到原版本
          <code title={revision.headSha}>{revision.headSha.slice(0, 8)}</code>
        </div>}
        {verified && questions.length > 0 && <div className="rv-chat-history" role="group" aria-label="问答记录">
          <input type="search" className="rv-route-search" placeholder="搜索问题或回答" aria-label="搜索问题或回答"
            autoComplete="off" spellCheck={false} value={history.query}
            onChange={event => browse({ query: event.target.value, offset: 0 })} />
          <small aria-live="polite">{seeking ? "查找中…" : page.length
            ? `${offset + 1}–${offset + page.length} / ${matches.length}${hasMore ? "+" : ""}` : "0 条"}</small>
          <button type="button" className="rv-btn" disabled={seeking || (!hasMore && offset + pageSize >= matches.length)}
            onClick={() => move(offset + pageSize)}>更早</button>
          <button type="button" className="rv-btn" disabled={!offset} onClick={() => move(Math.max(0, offset - pageSize))}>较新</button>
        </div>}
        <Conversation className="rv-chat-thread" initial="instant" resize="instant" contextRef={conversation}>
          {({ isAtBottom, scrollToBottom }) => <>
            <Conversation.Content scrollClassName="rv-dialog-body" className="rv-chat-messages" role="log" aria-label="问答记录">
              {!revision && <div className="rv-chat-empty"><MessagesSquare size={24} />
                <h3>本次审查暂时无法提问</h3>
                <p>请确认这是最新的审查版本，并请项目维护者检查 Codex 凭证和问答执行器。</p>
              </div>}
              {denied && <p role="status">无法读取智能问答。请确认登录账号和项目权限。草稿已清除，关闭后重新打开可重试。</p>}
              {available && !verified && !loadError && <p role="status">正在读取智能问答…</p>}
              {verified && archived && !questions.length && !loadError && <p>此版本没有保留的问答。</p>}
              {verified && readOnly && !questions.length && !loadError &&
                <p>暂无可查看的会话。提问需要项目 Developer 权限和可用的 Codex 凭证。</p>}
              {verified && !archived && !readOnly && !selection && !loadError &&
                <p>在差异中选择代码行，再点击「添加到对话」。</p>}
              {loadError === "retrying" && <p role="status">暂时无法读取智能问答，正在重试。</p>}
              {loadError === "stale" && <p role="status">审查版本已变化。请打开最新审查，核对提交后重新选择代码行。
                <button type="button" className="rv-btn" onClick={onReload}>重新载入本次审查</button></p>}
              {loadError === "stopped" && <p role="status">无法读取智能问答。关闭后重新打开可重试。</p>}
              {verified && !questions.length && selection && !loadError && !submitted &&
                <div className="rv-chat-empty">
                  <Sparkles size={25} aria-hidden="true" />
                  <h3>想了解这次变更的哪一部分？</h3>
                  <p>{items.length ? "已添加 " + items.length + " 项引用，可在下方预览。" : "直接提问，或拖选代码、点击文件或变更块旁的「＋」添加引用。"}</p>
                  {canAskReview && !text && !items.length && suggestions.map(prompt => (
                    <button type="button" key={prompt} disabled={busy} className="rv-chat-suggestion" onClick={() => {
                      setText(prompt);
                      panel.current?.querySelector("textarea")?.focus();
                    }}>{prompt}<Icon name="arrow" /></button>
                  ))}
                </div>}
              {verified && questions.length > 0 && !page.length && !loadError &&
                <p role="status">{seeking ? "正在读取更早的记录…" : history.query ? "未找到匹配的问答。" : "这条记录已不可用。"}</p>}
              {verified && page.map(question => (
                <section className="rv-discussion" key={question.id}>
                  <div className="rv-chat-mine">
                    {question.readOnly ? <small>他人共享 · 只读</small> : <>
                      <strong>{question.replyToQuestionId ? "我的追问" : "我的问题"}</strong>
                      {visibilitySelect(question)}
                    </>}
                    {question.replyToQuestionId && (hasMore || questions.some(row => row.id === question.replyToQuestionId)) &&
                      <button type="button" className="rv-chat-target" onClick={() =>
                        browse({ query: "", offset: 0, anchor: question.replyToQuestionId! })}>
                        <code>查看原问题 ↗</code>
                      </button>}
                    <p>{question.question}</p>
                    {question.fileIds?.map(fileId => {
                      const file = files.get(fileId);
                      return <button key={fileId} type="button" className="rv-chat-target" title="定位文件"
                        disabled={!file} onClick={() => onJumpFile(fileId)}>
                        <code>{file ? filePath(file) + " ↗" : "文件已不可用"}</code>
                      </button>;
                    })}
                    {question.hunks?.map(({ fileId, hunkId }) => {
                      const file = files.get(fileId);
                      const hunk = file?.hunks.find(item => item.hunkId === hunkId);
                      return <button key={hunkId} type="button" className="rv-chat-target" title="定位变更块"
                        disabled={!hunk} onClick={() => onJumpFile(fileId, hunkId)}>
                        <code>{file && hunk ? filePath(file) + " " + hunkRange(hunk) + " ↗" : "变更块已不可用"}</code>
                      </button>;
                    })}
                    {question.scope === "review" ? (!question.fileIds?.length && !question.hunks?.length && <code>本次审查</code>) :
                      (question.selections ?? [{ fileId: question.fileId, anchor: question.anchor, startColumn: undefined, endColumn: undefined }]).map(({ fileId, anchor, startColumn, endColumn }, i) =>
                        <button key={i} type="button" className="rv-chat-target" title="定位代码" disabled={!files.has(fileId)}
                          onClick={() => onJump({ fileId, anchor, start: startColumn, end: endColumn })}>
                          <code>{questionAnchorLabel(files.get(fileId), fileId, anchor)}
                            {startColumn ? " · 列 " + startColumn + "–" + endColumn : ""} ↗</code>
                        </button>)}
                    {Boolean(question.attachmentCount) && <small>附图 {question.attachmentCount} 张 · 仅本轮可用</small>}
                  </div>
                  <div className="rv-chat-turn">
                    <Sparkles size={15} aria-hidden="true" />
                    <strong>Agent 回答</strong>
                    <span className="rv-question-status" data-status={question.status}>
                      {questionStatus(question, archived)}
                    </span>
                    {!archived && !readOnly && canContinue(question) && question.id !== replyId &&
                      <button type="button" className="rv-icon-btn" disabled={busy} onClick={() => focusReply(question.id)}
                        title="从这里继续" aria-label="从这里继续"><Reply size={15} aria-hidden="true" /></button>}
                    {question.answer && <CopyPathButton text={question.answer} label="复制回答" ariaLabel="复制回答" />}
                    {(question.status === "FAILED" || question.status === "CANCELLED") && <CopyPathButton text={question.question} label="复制问题" ariaLabel="复制问题" />}
                  </div>
                  {question.answer && <div className="rv-discussion-body">
                    <Markdown privateAnswer privateLink={(href, label) => {
                      const item = [...citations.values()].find(entry => entry.questionId === question.id && entry.href === href);
                      if (!sources || !item) return label;
                      return <button type="button" className="rv-claim" data-evidence-id={item.id} aria-haspopup="dialog"
                        onClick={() => openSource(item.id)}>{label}<Icon name="source" /></button>;
                    }}>{question.answer}</Markdown>
                  </div>}
                  {!archived && !readOnly && !question.readOnly && (question.status === "FAILED" || question.status === "CANCELLED") && renderRecovery(question)}
                </section>
              ))}
              {verified && submitted && !questions.some(({ id }) => id === submitted) && <p role="status">等待处理</p>}
            </Conversation.Content>
            {(!isAtBottom || (verified && (offset > 0 || history.anchor || history.query))) &&
              <button type="button" className="rv-btn rv-chat-latest" onClick={() => {
                if (history !== latest) browse(latest);
                else void scrollToBottom();
              }}>
              <Icon name="down" />回到最新
            </button>}
          </>}
        </Conversation>
          {verified && selection && <form className="rv-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
            {canAskReview && <input hidden ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp" multiple
              aria-label="选择图片" disabled={busy || unavailable} onChange={event => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = "";
                if (files.length) void addImages(files);
              }} />}
            <InputGroup aria-label="问题与引用" className="rv-chat-input">
              <InputGroupAddon align="block-start" className="rv-composer-anchor">
                {(explicitReply || items.length > 0) && <AttachmentGroup aria-label="对话引用" className="rv-chat-context">
                  {explicitReply && <Attachment size="xs" className="rv-chat-ref">
                    <AttachmentTitle>{reply ? (active ? "引导 · " : "追问 · ") + reply.question.slice(0, 70) : questions.some(row => row.id === replyId) ? "本轮不可追问，请选择新对话。" : "正在确认本轮状态…"}</AttachmentTitle>
                  </Attachment>}
                  {items.map((item, i) => <Attachment size="xs" className="rv-chat-ref" key={JSON.stringify(item)}>
                    <details><summary><AttachmentTitle>{item.label} · {"anchor" in item
                      ? (item.anchor.side === "old" ? "旧" : "新") + (item.start ? " · 列 " + item.start + "–" + item.end : "")
                      : item.hunkId ? "变更块" : "文件"}</AttachmentTitle></summary>
                      <pre>{references[i]}</pre>
                      {"anchor" in item
                        ? <button className="rv-btn" type="button" onClick={() => onJump(item)}>定位代码 ↗</button>
                        : <button className="rv-btn" type="button" onClick={() => onJumpFile(item.fileId, item.hunkId)}>{item.hunkId ? "定位变更块" : "定位文件"} ↗</button>}</details>
                    <AttachmentAction type="button" className="rv-icon-btn" disabled={busy} onClick={() => onRemove(i)}
                      aria-label={"移除 " + item.label}><X size={14} /></AttachmentAction>
                  </Attachment>)}
                </AttachmentGroup>}
                {!items.length && !replyId && <span>当前 PR</span>}
                {images.length > 0 && <AttachmentGroup className="rv-private-images">{images.map((image, index) =>
                  <Attachment size="xs" key={index} className="rv-chat-ref">
                    <AttachmentMedia variant="image">
                      <button type="button" aria-label={"预览图片 " + (index + 1)}
                        onClick={() => setPreview(preview === image ? null : image)}>
                        <img alt="" width={36} height={36} src={"data:" + image.mimeType + ";base64," + image.data} />
                      </button>
                    </AttachmentMedia>
                    <AttachmentAction type="button" disabled={busy} className="rv-icon-btn" aria-label={"移除图片 " + (index + 1)}
                      onClick={() => {
                        if (preview === image) setPreview(null);
                        setImages(images.filter((_, i) => i !== index));
                      }}><X size={14} /></AttachmentAction>
                  </Attachment>)}</AttachmentGroup>}
                {preview && <button type="button" className="rv-chat-preview" onClick={() => setPreview(null)} aria-label="收起图片预览">
                  <img alt="所选配图" src={"data:" + preview.mimeType + ";base64," + preview.data} />
                </button>}
                <code className="rv-question-sha" title={selection.headSha}>HEAD {selection.headSha.slice(0, 8)}<span className="rv-sr-only">{selection.headSha.slice(8)}</span></code>
              </InputGroupAddon>
              {unavailable && <p role="status">此审查版本已不可提问。草稿仅保留在这里。请打开最新审查，核对提交后重新选择代码行。</p>}
              <InputGroupTextarea aria-label="问题" maxLength={4000} onPaste={event => {
                const files = Array.from(event.clipboardData.files);
                if (!files.length || !canAskReview) return;
                event.preventDefault();
                void addImages(files);
              }} onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault();
                  void send();
                }
              }} onChange={event => {
                attempt.current = null;
                setText(event.target.value);
              }} placeholder={steer || awaitingControl ? "补充当前回答的方向…" : active ? "补充方向，停止当前回答后继续…" : reply ? "继续追问…" : canAskReview ? "提问或粘贴图片…" : "针对所选代码行提问…"} readOnly={busy} rows={2} value={text} />
              {tooLong && <p role="status">文件、变更块和代码片段合计最多 8 项，选中代码最多 100 行、16 KiB。请移除部分引用。</p>}
              {error && <p className="rv-composer-error" role="alert">{error}</p>}
              <InputGroupAddon align="block-end" className="rv-composer-footer rv-composer-buttons">
                {canAskReview && <InputGroupButton className="rv-icon-btn" size="icon-sm" aria-label="添加图片"
                  title="选择图片，也可直接粘贴" disabled={busy || unavailable || images.length >= 4}
                  onClick={() => imagePicker.current?.click()}><Paperclip size={16} /></InputGroupButton>}
                <span role="status">{awaitingControl ? "暂不能继续引导，可等待或手动停止" :
                  steer ? (queuedFor === reply?.id && !question ? "引导已排队" : "引导当前回答，不中断") :
                  active ? "引导会先停止当前回答" : reply ? "继续对话" : "Enter 发送 · Shift + Enter 换行"}</span>
                {active && <InputGroupButton className="rv-btn" disabled={busy} onClick={() => void stop()}>停止</InputGroupButton>}
                <InputGroupButton className="rv-btn rv-primary" size="icon-sm" aria-label={active ? "引导" : "发送"} title={steer ? "引导当前回答" : active ? "停止并发送引导" : "发送"} disabled={unavailable || waiting || busy || tooLong || !question} type="submit"><Icon name="arrow" /></InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </form>}
        {verified && visibilityError && <p className="rv-composer-error" role="alert">{visibilityError}</p>}
        <footer className="rv-chat-privacy">
          {verified && selection && (replyId && !reply ? "正在确认会话…" : <>
            {reply ? "本会话" : "新会话"}{visibilitySelect(reply)}
          </>)}
          <span>不发布到 GitLab</span>
        </footer>
    </dialog>
    {verified && sources && revision && <>
      {!source && <EvidenceHoverLayer backend={sources} evidenceById={citations} viewId={viewId} onOpen={openSource} />}
      {source && <EvidenceCodeDialog backend={sources} evidence={source} viewId={viewId}
        headSha={source.side === "new" ? revision.headSha : revision.baseSha} projectUrl={projectUrl ?? ""}
        discussions={undefined} validationNote={undefined} onNavigate={setSourceId}
        group={[...citations.values()].filter(item => item.questionId === source.questionId).map(item => item.id)}
        onClose={() => {
          setSourceId("");
          panel.current?.querySelector<HTMLElement>(`[data-evidence-id="${CSS.escape(origin.current)}"]`)?.focus({ preventScroll: true });
        }}
        onOpenInDiff={() => {
          const target = questionCitationTarget(source, files.values());
          if (!target) return;
          returnToAnswer.current = origin.current;
          setSourceId("");
          onJump(target, true);
        }} />}
    </>}
    </>
  );
}
