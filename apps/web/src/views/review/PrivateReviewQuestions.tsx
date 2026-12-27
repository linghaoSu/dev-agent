import { useLayoutEffect, useEffect, useRef, useState } from "react";
import type { DiffFile } from "@ci-agent/shared";
import { StickToBottom as Conversation, type StickToBottomContext } from "use-stick-to-bottom";
import { MessagesSquare, PanelLeft, PanelRight, Paperclip, Sparkles, X } from "lucide-react";
import { Attachment, AttachmentAction, AttachmentGroup, AttachmentMedia, AttachmentTitle } from "../../components/ui/attachment.tsx";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "../../components/ui/input-group.tsx";
import { Markdown } from "../../components/ai-elements/markdown.tsx";
import { CopyPathButton } from "./CopyButton.tsx";
import { ApiError } from "../../api.ts";
import type { ChatTarget } from "./question-jump.ts";
import { Icon } from "./icons.tsx";
import { filePath } from "./model.ts";
import { pastePrivateImages, steerPrivateQuestion, type PrivateImage, cancelPrivateQuestion, questionAccessLost, questionAnchorLabel, listPrivateQuestions, postPrivateQuestion, questionAttempt, recoverQuestionSelections, sameQuestionRevision, type QuestionAttempt, type QuestionRevision, type QuestionReference, type QuestionSelection } from "./private-questions.ts";

type PrivateRow = Awaited<ReturnType<typeof listPrivateQuestions>>["questions"][number] & { hadControl?: boolean };

const suggestions = ["概括这次修改和影响范围", "哪些改动最容易引入回归？", "有哪些值得补充的测试？"];
const labels = { PENDING: "等待处理", RUNNING: "正在回答", COMPLETED: "已回答", FAILED: "提问失败，请稍后重试", CANCELLED: "已取消" };

function questionStatus({ status, admissionFailed, failureReason }: PrivateRow) {
  if (status !== "FAILED") return labels[status];
  if (admissionFailed) return "未能启动，请检查权限和版本后重试";
  if (failureReason === "timeout") return "回答超时，请稍后重试";
  if (failureReason === "model_http") return "模型服务返回错误，请稍后重试";
  return labels.FAILED;
}

export function PrivateReviewQuestions({ viewer, viewId, revision, open, denied, onAccessLost, items, onJump, onJumpFile, onRemove, onRestore, onSent, files, onOpen, onClose }: {
  viewer?: string;
  viewId: string;
  revision: QuestionRevision | null;
  open: boolean;
  denied: boolean;
  onAccessLost: () => void;
  items: QuestionReference[];
  onJump: (item: ChatTarget) => void;
  onJumpFile: (fileId: string) => void;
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
  const [loaded, setLoaded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const available = Boolean(revision) && !denied && !hidden;
  const verified = available && loaded;
  const [canAskReview, setCanAskReview] = useState(false);
  const [images, setImages] = useState<PrivateImage[]>([]);
  const [reading, setReading] = useState(false);
  const [loadError, setLoadError] = useState<"retrying" | "stopped" | "stale" | null>(null);
  const [error, setError] = useState("");
  const [staleRevision, setStaleRevision] = useState<QuestionRevision | null>(null);
  const [posting, setBusy] = useState(false);
  const busy = posting || reading;
  const [submitted, setSubmitted] = useState<string | null>(null);
  const attempt = useRef<QuestionAttempt | null>(null);
  const [replyId, setReplyId] = useState<string | null>(null);
  const [queuedFor, setQueuedFor] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const stopped = useRef(new Set<string>());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const reply = questions.find(row => row.id === replyId && row.canFollowUp === true && row.status !== "FAILED");
  const active = reply?.status === "PENDING" || reply?.status === "RUNNING";
  const steer = reply?.status === "RUNNING" && reply.canSteer === true && !items.length && !images.length;
  // Once a running turn offered live steering, a transient capability loss
  // must never turn Enter into cancellation. Stopping is still explicit.
  const awaitingControl = active && reply?.hadControl && !reply.canSteer && !items.length && !images.length;
  const selection = items[0] ?? (replyId || canAskReview || images.length ? revision : null);
  const selectionKey = JSON.stringify([items, replyId]);
  const references = items.map(item => {
    if (!("anchor" in item)) {
      const file = files.get(item.fileId);
      const paths = file?.oldPath && file.newPath && file.oldPath !== file.newPath
        ? file.oldPath + " → " + file.newPath : item.label;
      return paths + "\n引用本次提交中的文件变更，较长的差异会截取片段。";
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

  // A settled thread has no active poll. Recheck the viewer after switching tabs.
  useEffect(() => {
    if (!open) return;
    const update = () => setHidden(document.hidden);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [open]);

  useEffect(() => {
    if (!open || !available) {
      setLoaded(false);
      setLoadError(null);
      return;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    let retryDelay = 4000;
    const load = async () => {
      try {
        const { questions: rows, canAskReview } = await listPrivateQuestions(viewId, controller.signal, viewer);
        if (controller.signal.aborted) return;
        setLoaded(true);
        setCanAskReview(canAskReview === true);
        // A poll started before a confirmed stop may still report the old running state.
        setQuestions(previous => {
          const controlled = new Set(previous.filter(row => row.hadControl).map(row => row.id));
          return rows.map(row => ({
            ...row,
            hadControl: row.canSteer === true || controlled.has(row.id),
            status: stopped.current.has(row.id) ? "CANCELLED" as const : row.status,
          }));
        });
        setReplyId(id => rows.some(row => row.id === id && row.status === "FAILED") ? null : id);
        setLoadError(null);
        retryDelay = 4000;
        if (rows.some(({ status }) => status === "PENDING" || status === "RUNNING") ||
            (submitted && !rows.some(({ id }) => id === submitted))) timer = window.setTimeout(load, 4000);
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
        setLoadError("retrying");
        timer = window.setTimeout(load, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [open, viewer, viewId, available, submitted, refresh, onAccessLost]);

  const focusReply = (id: string | null) => {
    setReplyId(id);
    requestAnimationFrame(() => panel.current?.querySelector("textarea")?.focus());
  };

  useEffect(() => {
    if (open) {
      opened.current = true;
      const target = panel.current?.querySelector<HTMLElement>("[aria-label='关闭私有提问']");
      (panel.current?.querySelector("textarea") ?? target)?.focus({ preventScroll: true });
    } else if (opened.current) {
      launcher.current?.focus({ preventScroll: true });
    }
  }, [open, verified]);

  const unavailable = selection !== null &&
    (!sameQuestionRevision(selection, revision) || sameQuestionRevision(selection, staleRevision));
  const renderRecovery = (row: PrivateRow) => {
    const parentId = row.replyToQuestionId ?? null;
    const parent = parentId && questions.find(prior => prior.id === parentId && prior.canFollowUp &&
      (prior.status === "COMPLETED" || prior.status === "CANCELLED"));
    const restored = revision && recoverQuestionSelections(row, revision, files);
    const canRestore = row.fileIds?.length || row.scope !== "review" || (parent ? parent.scope === "review" : canAskReview);
    if (!restored || row.attachmentCount || (parentId && !parent) || !canRestore) {
      return <div className="rv-discussion-body rv-muted"><small>
        请复制问题后重试。
        {parentId && (parent ? "请在原回答下选择「追问」。" : "原回答暂时无法追问。")}
        {Boolean(row.fileIds?.length) && "请重新添加对应文件。"}
        {row.scope !== "review" && "请定位代码，重新选择并添加到对话。"}
        {Boolean(row.attachmentCount) && "原图片未保存，请重新添加。"}
      </small></div>;
    }
    const occupied = Boolean(text || items.length || images.length || (replyId && replyId !== parentId && replyId !== row.id));
    return <>
      <button type="button" className="rv-btn" disabled={busy || unavailable || occupied} onClick={() => {
        attempt.current = null;
        setError("");
        if (restored.length) onRestore(restored);
        setText(row.question);
        focusReply(parentId);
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
      setQuestions(rows => rows.map(row => row.id === id ? { ...row, status: "CANCELLED" as const } : row));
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
      const next = await postPrivateQuestion(viewId, items, question, id, { viewer, replyToQuestionId: reply?.id, revision: selection, images });
      void conversation.current?.scrollToBottom();
      setSubmitted(next);
      if (items.length) onSent(items);
      if (attempt.current?.id === id) {
        setText("");
        attempt.current = null;
        setPreview(null);
        setImages([]);
        setReplyId(canAskReview || reply ? next : null);
      }
    } catch (failure) {
      if (!mounted.current) return;
      if (questionAccessLost(failure)) return onAccessLost();
      if (failure instanceof ApiError && failure.reason === "review_view_stale") setStaleRevision(selection);
      else if (steer) setError(failure instanceof ApiError && failure.status === 409
        ? "本轮暂不接受引导，已保留草稿。请核对回答状态。"
        : "未确认引导是否送达，已保留草稿。请先核对回答，系统不会自动重发。");
      else setError(failure instanceof ApiError && failure.status === 422
        ? "无法提交。请检查当前引用、追问关联与个人凭证后重试。" : "提交失败，已保留草稿，请重试。");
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
    <dialog open aria-label="私有提问" className="rv-question-dialog" ref={panel} data-left={left}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (preview) return setPreview(null);
          const expanded = panel.current?.querySelector<HTMLDetailsElement>(".rv-chat-ref details[open]");
          if (expanded) { expanded.open = false; return; }
          onClose();
        }
      }}>
        <div className="rv-dialog-head">
          <div className="rv-chat-heading">
            <MessagesSquare size={19} aria-hidden="true" />
            <div><h2>智能问答</h2><small>本次审查 · {verified && active ? "正在回答" : "仅你可见"}</small></div>
          </div>
          <button className="rv-icon-btn" onClick={() => setLeft(!left)} type="button"
            title={left ? "移至右侧" : "移至左侧"} aria-label={left ? "移至右侧" : "移至左侧"}>
            {left ? <PanelRight size={16} /> : <PanelLeft size={16} />}
          </button>
          <button aria-label="关闭私有提问" className="rv-icon-btn" onClick={onClose} type="button">
            <span aria-hidden="true">−</span>
          </button>
        </div>
        <Conversation className="rv-chat-thread" initial="instant" resize="instant" contextRef={conversation}>
          {({ isAtBottom, scrollToBottom }) => <>
            <Conversation.Content scrollClassName="rv-dialog-body" className="rv-chat-messages" role="log" aria-label="私聊记录">
              {!revision && <div className="rv-chat-empty"><MessagesSquare size={24} />
                <h3>本次审查暂时无法提问</h3>
                <p>请确认这是最新的审查版本，并检查个人 Codex 凭证是否已绑定此项目。仍不可用时，请管理员检查问答执行器。</p>
                <a className="rv-btn" href="/settings/credentials" target="_blank" rel="noreferrer">查看我的凭证 ↗</a>
              </div>}
              {denied && <p role="status">无法读取私有提问。请确认登录账号和项目权限。草稿已清除，关闭后重新打开可重试。</p>}
              {available && !verified && !loadError && <p role="status">正在读取私有提问…</p>}
              {verified && !selection && !loadError &&
                <p>在差异中选择代码行，再点击「添加到对话」。</p>}
              {loadError === "retrying" && <p role="status">暂时无法读取私有提问，正在重试。</p>}
              {loadError === "stale" && <p role="status">审查版本已变化。请打开最新审查，核对提交后重新选择代码行。</p>}
              {loadError === "stopped" && <p role="status">无法读取私有提问。关闭后重新打开可重试。</p>}
              {verified && !questions.length && selection && !loadError && !submitted &&
                <div className="rv-chat-empty">
                  <Sparkles size={25} aria-hidden="true" />
                  <h3>想了解这次变更的哪一部分？</h3>
                  <p>{items.length ? "已添加 " + items.length + " 项引用，可在下方预览。" : "直接提问，或从文件标题和代码行添加引用。"}</p>
                  {canAskReview && !text && !items.length && suggestions.map(prompt => (
                    <button type="button" key={prompt} disabled={busy} className="rv-chat-suggestion" onClick={() => {
                      setText(prompt);
                      panel.current?.querySelector("textarea")?.focus();
                    }}>{prompt}<Icon name="arrow" /></button>
                  ))}
                </div>}
              {verified && [...questions].reverse().map(question => (
                <section className="rv-discussion" key={question.id}>
                  <div className="rv-chat-mine">
                    <strong>{question.replyToQuestionId ? "我的追问" : "我的问题"}</strong>
                    <p>{question.question}</p>
                    {question.fileIds?.map(fileId => {
                      const file = files.get(fileId);
                      return <button key={fileId} type="button" className="rv-chat-target" title="定位文件"
                        disabled={!file} onClick={() => onJumpFile(fileId)}>
                        <code>{file ? filePath(file) + " ↗" : "文件已不可用"}</code>
                      </button>;
                    })}
                    {question.scope === "review" ? (!question.fileIds?.length && <code>本次审查</code>) :
                      (question.selections ?? [{ fileId: question.fileId, anchor: question.anchor, startColumn: undefined, endColumn: undefined }]).map(({ fileId, anchor, startColumn, endColumn }, i) =>
                        <button key={i} type="button" className="rv-chat-target" title="定位代码"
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
                      {questionStatus(question)}
                    </span>
                    {question.answer && <CopyPathButton text={question.answer} label="复制回答" ariaLabel="复制回答" />}
                    {(question.status === "FAILED" || question.status === "CANCELLED") && <CopyPathButton text={question.question} label="复制问题" ariaLabel="复制问题" />}
                  </div>
                  {question.answer && <div className="rv-discussion-body">
                    <Markdown privateAnswer>{question.answer}</Markdown>
                  </div>}
                  {(question.status === "FAILED" || question.status === "CANCELLED") && renderRecovery(question)}
                  {question.canFollowUp === true && question.status !== "FAILED" && question.id !== replyId && <button type="button" disabled={busy}
                    className="rv-btn" onClick={() => focusReply(question.id)}>
                    {question.status === "PENDING" || question.status === "RUNNING" ? "引导或停止" : "追问"}
                  </button>}
                </section>
              ))}
              {verified && submitted && !questions.some(({ id }) => id === submitted) && <p role="status">等待处理</p>}
            </Conversation.Content>
            {!isAtBottom && <button type="button" className="rv-btn rv-chat-latest" onClick={() => void scrollToBottom()}>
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
                {(replyId || items.length > 0) && <AttachmentGroup aria-label="对话引用" className="rv-chat-context">
                  {replyId && <Attachment size="xs" className="rv-chat-ref">
                    <AttachmentTitle>{reply ? (active ? "引导 · " : "追问 · ") + reply.question.slice(0, 70) : questions.some(row => row.id === replyId) ? "本轮不可追问，请取消关联。" : "正在确认本轮状态…"}</AttachmentTitle>
                    <AttachmentAction type="button" className="rv-icon-btn" disabled={busy} onClick={() => setReplyId(null)} aria-label="取消追问"><X size={14} /></AttachmentAction>
                  </Attachment>}
                  {items.map((item, i) => <Attachment size="xs" className="rv-chat-ref" key={JSON.stringify(item)}>
                    <details><summary><AttachmentTitle>{item.label} · {"anchor" in item
                      ? (item.anchor.side === "old" ? "旧" : "新") + (item.start ? " · 列 " + item.start + "–" + item.end : "")
                      : "文件"}</AttachmentTitle></summary>
                      <pre>{references[i]}</pre>
                      {"anchor" in item
                        ? <button className="rv-btn" type="button" onClick={() => onJump(item)}>定位代码 ↗</button>
                        : <button className="rv-btn" type="button" onClick={() => onJumpFile(item.fileId)}>定位文件 ↗</button>}</details>
                    <AttachmentAction type="button" className="rv-icon-btn" disabled={busy} onClick={() => onRemove(i)}
                      aria-label={"移除 " + item.label}><X size={14} /></AttachmentAction>
                  </Attachment>)}
                </AttachmentGroup>}
                {!items.length && !replyId && <span>本次审查</span>}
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
              {tooLong && <p role="status">文件和代码片段合计最多 8 项，选中代码最多 100 行、16 KiB。请移除部分引用。</p>}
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
        <footer className="rv-chat-privacy"><Icon name="lock" />仅你可见 · 不发布到 GitLab</footer>
    </dialog>
  );
}
