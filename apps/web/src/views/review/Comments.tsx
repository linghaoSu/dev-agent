import { useSyncExternalStore, useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import type { ReviewViewCommentAnchor, ReviewViewDiscussion, ReviewViewDraft, ReviewViewNote } from "@ci-agent/shared";

import type { ReviewViewBackend } from "./backend.ts";
import {
  type CommentBuffer,
  draftSummary,
  insertBlock,
  originalPositionText,
  resolvedSummary,
  wrapSelection,
  type GitLabUrlContext,
  type TextEdit,
} from "./comments.ts";
import { useModalDialog } from "./Dialogs.tsx";
import type { CommentActions, CommentsState } from "./hooks.ts";
import { Icon } from "./icons.tsx";
import { formatTime, type ControlState, type ReviewIndex } from "./model.ts";
import { sanitizeGitLabHtml } from "./sanitize.ts";

/** What every comment widget needs; provided once by the workspace. */
export interface CommentEnv {
  state: CommentsState;
  actions: CommentActions;
  backend: ReviewViewBackend;
  urlCtx: GitLabUrlContext;
  agent: string;
  toast: (message: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** GitLab award names this page offers and draws; anything else shows its name. */
const EMOJI: Record<string, string> = {
  thumbsup: "👍",
  thumbsdown: "👎",
  smile: "😄",
  tada: "🎉",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
  confused: "😕",
};
const PICKER = ["thumbsup", "thumbsdown", "smile", "tada", "heart", "rocket", "eyes", "confused"];

/** GitLab's HTML, rebuilt through the allow-list sanitizer before it reaches the DOM. */
export function SafeHtml({ html, urlCtx, className }: { html: string; urlCtx: GitLabUrlContext; className?: string }) {
  const safe = sanitizeGitLabHtml(html, urlCtx);
  // eslint-disable-next-line react/no-danger -- sanitized by sanitizeGitLabHtml (allow-list, URLs rewritten)
  return <div className={className ? `rv-md ${className}` : "rv-md"} dangerouslySetInnerHTML={{ __html: safe }} />;
}

function Avatar({ username, bot }: { username: string; bot: boolean }) {
  return (
    <span aria-hidden="true" className="rv-avatar">
      {bot ? <Icon name="agent" /> : (username.slice(0, 1) || "?").toUpperCase()}
    </span>
  );
}

function disabledTitle(control: ControlState): string | undefined {
  return control.enabled ? undefined : control.reason;
}

// ---------------------------------------------------------------------------
// Markdown textarea with toolbar, paste / drop uploads (shared by the composer, replies and edits)
// ---------------------------------------------------------------------------

interface UploadItem {
  id: number;
  name: string;
  percent: number;
  status: "uploading" | "failed";
  error?: string;
}

export function MarkdownField({
  env,
  value,
  buffer,
  onChange,
  label,
  placeholder,
  disabled,
  autoFocus,
  minRows,
  extraTools,
  onUploadingChange,
}: {
  env: CommentEnv;
  value: string;
  buffer?: CommentBuffer;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  minRows?: number;
  /** Tools before the generic ones, e.g.「插入建议」. */
  extraTools?: (apply: (edit: (text: string, start: number, end: number) => TextEdit | null) => void) => ReactNode;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [preview, setPreview] = useState<{ status: "loading" | "ready" | "error"; html: string; error?: string } | null>(null);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const nextUpload = useRef(0);
  const inFlight = useRef(0);
  // Uploads finish after the render that started them; they insert into the latest text.
  const valueRef = useRef(value);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);
  const id = useId();
  const uploadSettled = () => {
    inFlight.current -= 1;
    if (inFlight.current === 0) onUploadingChange?.(false);
  };

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  useEffect(() => {
    if (tab !== "preview") return;
    let cancelled = false;
    if (!value.trim()) {
      setPreview({ status: "ready", html: "" });
      return;
    }
    setPreview({ status: "loading", html: "" });
    env.backend
      .markdown(value)
      .then((html) => !cancelled && setPreview({ status: "ready", html }))
      .catch((error: unknown) => !cancelled && setPreview({ status: "error", html: "", error: messageOf(error) }));
    return () => {
      cancelled = true;
    };
  }, [env.backend, tab, value]);

  const apply = (edit: (text: string, start: number, end: number) => TextEdit | null) => {
    const textarea = textareaRef.current;
    const latest = buffer?.snapshot().text ?? valueRef.current;
    const start = textarea?.selectionStart ?? latest.length;
    const end = textarea?.selectionEnd ?? start;
    const result = edit(latest, start, end);
    if (!result) return;
    onChange(result.text);
    setTab("edit");
    window.requestAnimationFrame(() => {
      const field = textareaRef.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(result.cursor, result.selectEnd ?? result.cursor);
    });
  };

  const upload = (files: Iterable<File>) => {
    for (const file of files) {
      const uploadId = (nextUpload.current += 1);
      inFlight.current += 1;
      if (inFlight.current === 1) onUploadingChange?.(true);
      setUploads((current) => [...current, { id: uploadId, name: file.name, percent: 0, status: "uploading" }]);
      env.backend
        .upload(file, (percent) => setUploads((current) => current.map((item) => (item.id === uploadId ? { ...item, percent } : item))))
        .then((result) => {
          setUploads((current) => current.filter((item) => item.id !== uploadId));
          // The caret may have moved while uploading; append at the current selection.
          apply((text, start, end) => insertBlock(text, result.markdown, start, end));
        })
        .catch((error: unknown) =>
          setUploads((current) => current.map((item) => (item.id === uploadId ? { ...item, status: "failed", error: messageOf(error) } : item))),
        )
        .finally(uploadSettled);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (files.length === 0) return;
    event.preventDefault();
    upload(files);
  };
  const onDrop = (event: DragEvent<HTMLTextAreaElement>) => {
    const files = [...event.dataTransfer.files];
    if (files.length === 0) return;
    event.preventDefault();
    upload(files);
  };

  const tools: Array<{ key: string; label: string; icon: "bold" | "source" | "link"; edit: (text: string, start: number, end: number) => TextEdit }> = [
    { key: "bold", label: "粗体", icon: "bold", edit: (text, start, end) => wrapSelection(text, start, end, "**", "**", "粗体") },
    { key: "code", label: "代码", icon: "source", edit: (text, start, end) => wrapSelection(text, start, end, "`", "`", "code") },
    { key: "link", label: "链接", icon: "link", edit: (text, start, end) => wrapSelection(text, start, end, "[", "](url)", "链接文字") },
  ];

  return (
    <div className="rv-md-field">
      <div className="rv-composer-nav">
        <div aria-label={`${label}：编辑与预览`} className="rv-composer-tabs" role="tablist">
          <button aria-controls={`${id}-panel`} aria-selected={tab === "edit"} id={`${id}-edit`} onClick={() => setTab("edit")} role="tab" type="button">
            编辑
          </button>
          <button
            aria-controls={`${id}-panel`}
            aria-selected={tab === "preview"}
            id={`${id}-preview`}
            onClick={() => setTab("preview")}
            role="tab"
            type="button"
          >
            预览
          </button>
        </div>
        <div aria-label="Markdown 工具栏" className="rv-composer-tools" role="toolbar">
          {extraTools?.(apply)}
          {tools.map((tool) => (
            <button aria-label={tool.label} disabled={disabled} key={tool.key} onClick={() => apply(tool.edit)} title={tool.label} type="button">
              <Icon name={tool.icon} />
            </button>
          ))}
          <button aria-label="附件" disabled={disabled} onClick={() => fileRef.current?.click()} title="上传附件（也可粘贴或拖入）" type="button">
            <Icon name="attachment" />
          </button>
          <input
            hidden
            multiple
            onChange={(event) => {
              upload([...(event.currentTarget.files ?? [])]);
              event.currentTarget.value = "";
            }}
            ref={fileRef}
            type="file"
          />
        </div>
      </div>
      <div aria-labelledby={`${id}-${tab}`} id={`${id}-panel`} role="tabpanel">
        {tab === "edit" ? (
          <div className="rv-composer-editor">
            <textarea
              aria-label={`${label}，支持 Markdown，可粘贴或拖入附件`}
              disabled={disabled}
              maxLength={1_000_000}
              onChange={(event) => onChange(event.currentTarget.value)}
              onDragOver={(event) => {
                if (event.dataTransfer.types.includes("Files")) event.preventDefault();
              }}
              onDrop={onDrop}
              onPaste={onPaste}
              placeholder={placeholder}
              ref={textareaRef}
              rows={minRows ?? 5}
              spellCheck={false}
              value={value}
            />
          </div>
        ) : (
          <div aria-busy={preview?.status === "loading"} className="rv-composer-preview">
            {preview?.status === "loading" ? <p className="rv-muted rv-small">正在用 GitLab 渲染预览…</p> : null}
            {preview?.status === "error" ? <p className="rv-danger rv-small">预览失败：{preview.error}</p> : null}
            {preview?.status === "ready" ? (
              preview.html ? <SafeHtml html={preview.html} urlCtx={env.urlCtx} /> : <p className="rv-muted rv-small">没有可预览的内容</p>
            ) : null}
          </div>
        )}
      </div>
      {uploads.map((item) => (
        <div className={item.status === "failed" ? "rv-upload-row rv-failed" : "rv-upload-row"} key={item.id} role={item.status === "failed" ? "alert" : undefined}>
          <Icon name="attachment" />
          <span className="rv-upload-name">{item.name}</span>
          {item.status === "uploading" ? (
            <>
              <span>上传中</span>
              <span aria-label={`${item.name} 上传进度`} aria-valuemax={100} aria-valuemin={0} aria-valuenow={item.percent} className="rv-upload-bar" role="progressbar">
                <i style={{ width: `${item.percent}%` }} />
              </span>
              <span className="rv-mono">{item.percent}%</span>
            </>
          ) : (
            <>
              <span className="rv-upload-error">上传失败：{item.error}</span>
              <button className="rv-text-button" onClick={() => setUploads((current) => current.filter((entry) => entry.id !== item.id))} type="button">
                移除
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// New comment composer, right under the selected lines (§13.8)
// ---------------------------------------------------------------------------

export interface ComposerTarget {
  publishAnchor?: ReviewViewCommentAnchor | null;
  anchor: ReviewViewCommentAnchor;
  fileId: string;
  /** "src/a.ts:21–23". */
  label: string;
  lineCount: number;
}

export function Composer({
  env,
  target,
  buffer,
  onCancel,
  onDone,
  suggestion,
}: {
  env: CommentEnv;
  target: ComposerTarget;
  buffer: CommentBuffer;
  onCancel: () => void;
  onDone: () => void;
  /** The suggestion block for the selection, fetching the file's lines first when needed; null when not applicable. */
  suggestion: () => Promise<string | null>;
}) {
  const { text, uploads } = useSyncExternalStore(buffer.subscribe, buffer.snapshot, buffer.snapshot);
  const { controls, reviewing } = env.state;
  const anchor = target.publishAnchor === undefined ? target.anchor : target.publishAnchor;
  const [busy, setBusy] = useState<"draft" | "now" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const uploading = uploads > 0;
  const empty = text.trim() === "";
  const submit = async (draft: boolean) => {
    if (!anchor || !controls.comment.enabled || empty || uploading) return;
    setBusy(draft ? "draft" : "now");
    setError(null);
    try {
      await env.actions.comment(anchor, text, draft);
      env.toast(draft ? "已添加到评审（GitLab 草稿）" : "评论已发布到 GitLab");
      onDone();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section aria-label={`在 ${target.label} 添加评论`} className="rv-composer" data-composer="">
      <div className="rv-composer-anchor">
        <Icon name="finding" />
        <span className="rv-mono">{target.label}</span>
        <span>已选择 {target.lineCount} 行</span>
        <button aria-label="关闭评论输入框" className="rv-text-button" onClick={onCancel} type="button">
          <Icon name="close" />
        </button>
      </div>
      <MarkdownField
        autoFocus
        disabled={!controls.comment.enabled}
        env={env}
        extraTools={(apply) => (
          <button
            aria-label="插入建议"
            disabled={!controls.comment.enabled}
            onClick={() => {
              void suggestion()
                .then((block) => {
                  if (block === null) {
                    env.toast("删除行不能插入建议：请选到新代码的行");
                    return;
                  }
                  apply((current, start, end) => insertBlock(current, block, start, end));
                })
                .catch((failure: unknown) => setError(`取文件内容失败：${messageOf(failure)}`));
            }}
            title="插入建议（以所选行原文预填）"
            type="button"
          >
            <Icon name="suggest" />
          </button>
        )}
        label="评论正文"
        minRows={6}
        buffer={buffer}
        onChange={buffer.setText}
        onUploadingChange={buffer.uploading}
        placeholder="写下评论；支持 Markdown、建议修改与附件"
        value={text}
      />
      {!anchor ? <p className="rv-composer-error" role="alert">所选行无法连续对应到 MR 全部改动，请缩小选区或返回全部改动。</p> : null}
      {error ? (
        <p className="rv-composer-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="rv-composer-footer">
        <div className="rv-composer-buttons">
          <button
            className="rv-btn rv-primary"
            disabled={!anchor || !controls.comment.enabled || empty || uploading || busy !== null}
            onClick={() => void submit(true)}
            title={disabledTitle(controls.comment)}
            type="button"
          >
            {busy === "draft" ? "正在保存…" : reviewing ? "添加到评审" : "开始评审"}
          </button>
          <button
            className="rv-btn"
            disabled={!anchor || !controls.comment.enabled || empty || uploading || busy !== null}
            onClick={() => void submit(false)}
            title={disabledTitle(controls.comment)}
            type="button"
          >
            {busy === "now" ? "正在发布…" : "立即评论"}
          </button>
          <button className="rv-text-button" onClick={onCancel} type="button">
            取消
          </button>
        </div>
        <p>{controls.comment.enabled ? "以你的 GitLab 身份发布 · 内容存储在 GitLab" : controls.comment.reason}</p>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

/** One write at a time per widget: busy flag and the last error, shown next to it. */
function useRun() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (operation: () => Promise<void>, done?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      done?.();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function ErrorLine({ error }: { error: string | null }) {
  return error ? (
    <p className="rv-composer-error" role="alert">
      {error}
    </p>
  ) : null;
}

/** 「•••」on the user's own note: edit, delete (reply-scope writes, §13.8-5). */
function OwnNoteMenu({ reply, busy, onEdit, onDelete }: { reply: ControlState; busy: boolean; onEdit: () => void; onDelete: () => void }) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  const close = () => menuRef.current?.removeAttribute("open");
  return (
    <details className="rv-note-menu" ref={menuRef}>
      <summary aria-label="自己的评论操作" title={disabledTitle(reply)}>
        <Icon name="more" />
      </summary>
      <div className="rv-note-options">
        <button
          disabled={!reply.enabled}
          onClick={() => {
            close();
            onEdit();
          }}
          type="button"
        >
          编辑
        </button>
        <button
          disabled={!reply.enabled || busy}
          onClick={() => {
            close();
            if (window.confirm("删除这条评论？GitLab 上也会一并删除。")) onDelete();
          }}
          type="button"
        >
          删除
        </button>
      </div>
    </details>
  );
}

/** Award emoji: the note's reactions (pressed when mine) and a small picker to add one. */
function AwardBar({ note, reply, busy, onAward }: { note: ReviewViewNote; reply: ControlState; busy: boolean; onAward: (name: string, add: boolean) => void }) {
  const [picker, setPicker] = useState(false);
  const awards = note.awards.filter((award) => award.count > 0);
  return (
    <>
      {awards.map((award) => (
        <button
          aria-label={`${award.mine ? "取消" : "添加"} ${award.name} 回应，共 ${award.count} 人`}
          aria-pressed={award.mine}
          className="rv-award"
          disabled={!reply.enabled || busy}
          key={award.name}
          onClick={() => onAward(award.name, !award.mine)}
          title={disabledTitle(reply) ?? award.name}
          type="button"
        >
          <span aria-hidden="true">{EMOJI[award.name] ?? `:${award.name}:`}</span> {award.count}
        </button>
      ))}
      <span className="rv-award-picker">
        <button aria-expanded={picker} className="rv-text-button" disabled={!reply.enabled} onClick={() => setPicker((open) => !open)} title={disabledTitle(reply)} type="button">
          <Icon name="plus" />
          添加回应
        </button>
        {picker ? (
          <span aria-label="选择表情" className="rv-emoji-menu" role="group">
            {PICKER.map((name) => {
              const mine = awards.some((award) => award.name === name && award.mine);
              return (
                <button
                  aria-label={name}
                  aria-pressed={mine}
                  key={name}
                  onClick={() => {
                    setPicker(false);
                    onAward(name, !mine);
                  }}
                  title={name}
                  type="button"
                >
                  {EMOJI[name]}
                </button>
              );
            })}
          </span>
        ) : null}
      </span>
    </>
  );
}

function threadStateLabel(discussion: ReviewViewDiscussion): string {
  if (!discussion.resolvable) return "评论";
  return discussion.resolved ? "已解决" : "未解决";
}

function NoteView({ env, note, discussion, first }: { env: CommentEnv; note: ReviewViewNote; discussion: ReviewViewDiscussion; first: boolean }) {
  const { reply } = env.state.controls;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.body);
  const { busy, error, run } = useRun();
  const edited = Boolean(note.updatedAt) && note.updatedAt !== note.createdAt;
  return (
    <article className="rv-note" id={`rv-note-${note.noteId}`}>
      <div className="rv-discussion-head">
        <Avatar bot={note.author.bot} username={note.author.username} />
        <span className="rv-discussion-author" title={note.author.name}>
          @{note.author.username}
        </span>
        {note.author.bot ? <span className="rv-mini-badge">bot · {env.agent}</span> : null}
        <time dateTime={note.createdAt}>{formatTime(note.createdAt, true)}</time>
        {edited ? <span className="rv-faint rv-small">已编辑</span> : null}
        {first ? <span className="rv-thread-state">{threadStateLabel(discussion)}</span> : null}
        {note.canEdit ? (
          <OwnNoteMenu
            busy={busy}
            onDelete={() => void run(() => env.actions.deleteNote(note.noteId))}
            onEdit={() => {
              setDraft(note.body);
              setEditing(true);
            }}
            reply={reply}
          />
        ) : null}
      </div>
      {editing ? (
        <div className="rv-editing-note">
          <MarkdownField env={env} label="编辑自己的评论" minRows={3} onChange={setDraft} value={draft} />
          <div className="rv-reply-bottom">
            <button
              className="rv-btn"
              disabled={!reply.enabled || busy || draft.trim() === ""}
              onClick={() => void run(() => env.actions.editNote(note.noteId, draft), () => setEditing(false))}
              type="button"
            >
              {busy ? "正在保存…" : "保存修改"}
            </button>
            <button className="rv-text-button" onClick={() => setEditing(false)} type="button">
              取消
            </button>
          </div>
        </div>
      ) : (
        <SafeHtml className="rv-discussion-body" html={note.bodyHtml} urlCtx={env.urlCtx} />
      )}
      <div className="rv-discussion-actions">
        <AwardBar busy={busy} note={note} onAward={(name, add) => void run(() => env.actions.award(note.noteId, name, add))} reply={reply} />
        {note.webUrl ? (
          <a className="rv-text-button" href={note.webUrl} rel="noopener noreferrer" target="_blank" title="在 GitLab 中打开">
            <Icon name="external" />
          </a>
        ) : null}
      </div>
      <ErrorLine error={error} />
    </article>
  );
}

/** A pending comment of the user's (GitLab draft note): marked「草稿」, editable and deletable until published. */
export function DraftNote({ env, draft }: { env: CommentEnv; draft: ReviewViewDraft }) {
  const { controls, currentUser } = env.state;
  const [html, setHtml] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    env.actions
      .markdown(draft.body)
      .then((rendered) => !cancelled && setHtml(rendered))
      .catch(() => !cancelled && setHtml(null));
    return () => {
      cancelled = true;
    };
  }, [draft.body, env.actions]);

  const run = async (operation: () => Promise<void>, done?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      done?.();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="rv-note rv-draft-note" data-draft={draft.draftId}>
      <div className="rv-discussion-head">
        <Avatar bot={false} username={currentUser?.username ?? "我"} />
        <span className="rv-discussion-author">@{currentUser?.username ?? "我"}</span>
        <span className="rv-draft-label">草稿</span>
        <span className="rv-thread-state">待提交</span>
      </div>
      {editing ? (
        <div className="rv-editing-note">
          <MarkdownField env={env} label="编辑草稿" minRows={3} onChange={setText} value={text} />
          <div className="rv-reply-bottom">
            <button
              className="rv-btn"
              disabled={!controls.reply.enabled || busy || text.trim() === ""}
              onClick={() => void run(() => env.actions.editDraft(draft.draftId, text), () => setEditing(false))}
              type="button"
            >
              {busy ? "正在保存…" : "保存草稿"}
            </button>
            <button className="rv-text-button" onClick={() => setEditing(false)} type="button">
              取消
            </button>
          </div>
        </div>
      ) : html !== null ? (
        <SafeHtml className="rv-discussion-body" html={html} urlCtx={env.urlCtx} />
      ) : (
        <div className="rv-discussion-body rv-pre">{draft.body}</div>
      )}
      <div className="rv-discussion-actions">
        <button
          className="rv-text-button"
          disabled={!controls.reply.enabled || busy}
          onClick={() => {
            setText(draft.body);
            setEditing(true);
          }}
          title={disabledTitle(controls.reply)}
          type="button"
        >
          编辑
        </button>
        <button
          className="rv-text-button"
          disabled={!controls.reply.enabled || busy}
          onClick={() => void run(() => env.actions.deleteDraft(draft.draftId))}
          title={disabledTitle(controls.reply)}
          type="button"
        >
          删除草稿
        </button>
      </div>
      {error ? (
        <p className="rv-composer-error" role="alert">
          {error}
        </p>
      ) : null}
    </article>
  );
}

function ReplyBox({ env, discussion, onClose }: { env: CommentEnv; discussion: ReviewViewDiscussion; onClose: () => void }) {
  const { controls, reviewing } = env.state;
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const send = async (draft: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await env.actions.reply(discussion.discussionId, text, draft);
      env.toast(draft ? "回复已添加到评审（GitLab 草稿）" : "回复已发布到 GitLab");
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  const author = discussion.notes[0]?.author.username;
  const blocked = !controls.reply.enabled || busy || uploading || text.trim() === "";
  return (
    <div className="rv-reply-box">
      <MarkdownField
        autoFocus
        disabled={!controls.reply.enabled}
        env={env}
        label={author ? `回复 @${author}` : "回复讨论"}
        minRows={3}
        onChange={setText}
        onUploadingChange={setUploading}
        placeholder="回复讨论…"
        value={text}
      />
      {error ? (
        <p className="rv-composer-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="rv-reply-bottom">
        {reviewing ? (
          <>
            <button className="rv-btn rv-primary" disabled={blocked} onClick={() => void send(true)} type="button">
              添加到评审
            </button>
            <button className="rv-btn" disabled={blocked} onClick={() => void send(false)} type="button">
              立即回复
            </button>
          </>
        ) : (
          <button className="rv-btn" disabled={blocked} onClick={() => void send(false)} type="button">
            {busy ? "正在发布…" : "回复"}
          </button>
        )}
        <button className="rv-text-button" onClick={onClose} type="button">
          取消
        </button>
        <span className="rv-small rv-muted">{controls.reply.enabled ? "以你的 GitLab 身份" : controls.reply.reason}</span>
      </div>
    </div>
  );
}

function ThreadActions({
  discussion,
  reply,
  busy,
  onReply,
  onToggleResolved,
  onCollapse,
}: {
  discussion: ReviewViewDiscussion;
  reply: ControlState;
  busy: boolean;
  onReply: () => void;
  onToggleResolved: () => void;
  onCollapse: () => void;
}) {
  return (
    <div className="rv-thread-actions">
      <button className="rv-text-button" disabled={!reply.enabled} onClick={onReply} title={disabledTitle(reply)} type="button">
        <Icon name="finding" />
        回复
      </button>
      {discussion.resolvable ? (
        <button className="rv-text-button" disabled={!reply.enabled || busy} onClick={onToggleResolved} title={disabledTitle(reply)} type="button">
          <Icon name={discussion.resolved ? "refresh" : "check"} />
          {discussion.resolved ? "重新打开" : "解决讨论"}
        </button>
      ) : null}
      {discussion.resolved ? (
        <button aria-expanded="true" className="rv-text-button" onClick={onCollapse} type="button">
          收起
        </button>
      ) : null}
    </div>
  );
}

export function Thread({ env, discussion, showOriginal }: { env: CommentEnv; discussion: ReviewViewDiscussion; showOriginal?: boolean }) {
  // Resolved threads start collapsed (§13.5); the reader's own toggle wins until the thread is resolved or reopened.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [replying, setReplying] = useState(false);
  const { busy, error, run } = useRun();
  const open = toggled ?? !discussion.resolved;
  const replies = env.state.draftReplies.get(discussion.discussionId) ?? [];
  if (!open) {
    return (
      <section className="rv-discussion rv-collapsed" data-discussion={discussion.discussionId}>
        <button aria-expanded="false" className="rv-resolved-toggle" onClick={() => setToggled(true)} type="button">
          <Icon name="check" />
          {resolvedSummary(discussion)} · 展开
        </button>
      </section>
    );
  }
  const bot = discussion.notes.some((note) => note.author.bot);
  const original = discussion.originalPosition;
  const originalPath = original?.newLine !== undefined ? original.newPath : original?.oldPath ?? original?.newPath;
  return (
    <section className={bot ? "rv-discussion rv-bot-discussion" : "rv-discussion"} data-discussion={discussion.discussionId}>
      {showOriginal ? <p className="rv-original-position" title={original?.baseSha ?? original?.headSha}>
        {originalPositionText(original)}{originalPath && <> · <bdi style={{ overflowWrap: "anywhere" }}>{originalPath}</bdi></>}
      </p> : null}
      {discussion.notes.map((note, position) => (
        <NoteView discussion={discussion} env={env} first={position === 0} key={note.noteId} note={note} />
      ))}
      {replies.map((draft) => (
        <DraftNote draft={draft} env={env} key={draft.draftId} />
      ))}
      {replying ? (
        <ReplyBox discussion={discussion} env={env} onClose={() => setReplying(false)} />
      ) : (
        <ThreadActions
          busy={busy}
          discussion={discussion}
          onCollapse={() => setToggled(false)}
          onReply={() => setReplying(true)}
          onToggleResolved={() => void run(() => env.actions.resolve(discussion.discussionId, !discussion.resolved), () => setToggled(null))}
          reply={env.state.controls.reply}
        />
      )}
      <ErrorLine error={error} />
    </section>
  );
}

/** The file header's「过期讨论」: positions on older commits, as GitLab marks them outdated. */
export function OutdatedSection({ env, discussions, title = "过期讨论" }: { env: CommentEnv; discussions: ReviewViewDiscussion[]; title?: string }) {
  if (discussions.length === 0) return null;
  return (
    <details className="rv-outdated-section">
      <summary>
        <Icon name="history" />
        {title} {discussions.length}
        <Icon className="rv-chevron" name="down" />
      </summary>
      <div className="rv-outdated-body">
        <p>位置相对旧提交，与 GitLab 的 outdated 一致；仍可回复与解决。</p>
        {discussions.map((discussion) => (
          <Thread discussion={discussion} env={env} key={discussion.discussionId} showOriginal />
        ))}
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Batch review: confirm and publish every draft at once (§13.5, §13.8-4)
// ---------------------------------------------------------------------------

export function PublishDialog({
  env,
  open,
  index,
  mergeRequestIid,
  onClose,
}: {
  env: CommentEnv;
  open: boolean;
  index: ReviewIndex;
  mergeRequestIid: number;
  onClose: () => void;
}) {
  const ref = useModalDialog(open, onClose);
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { drafts, discussions, controls } = env.state;
  const items = draftSummary(drafts, index.hunkById, discussions);
  const publish = async () => {
    if (!controls.publish.enabled) return;
    setBusy(true);
    setError(null);
    const count = drafts.length;
    try {
      await env.actions.publish(summary);
      setSummary("");
      env.toast(`已发布 ${count} 条评论${summary.trim() ? "和评审总述" : ""}到 MR !${mergeRequestIid}`);
      ref.current?.close();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog aria-labelledby="rv-publish-title" className="rv-review-dialog" ref={ref}>
      <div className="rv-dialog-head">
        <div>
          <h2 id="rv-publish-title">提交评审 · {drafts.length} 条草稿</h2>
          <p className="rv-small rv-muted">所有草稿将一次性发布到 MR !{mergeRequestIid}</p>
        </div>
        <button aria-label="关闭提交评审" className="rv-icon-btn" onClick={() => ref.current?.close()} type="button">
          <Icon name="close" />
        </button>
      </div>
      <div className="rv-dialog-body">
        {items.length > 0 ? (
          <ul className="rv-draft-summary-list">
            {items.map((item) => (
              <li key={item.draftId}>
                <code>{item.location}</code>
                <p>{item.excerpt || "（空）"}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rv-muted rv-small">没有待提交的草稿。</p>
        )}
        <label className="rv-field-label" htmlFor="rv-publish-summary">
          评审总述<span>选填</span>
        </label>
        <textarea
          id="rv-publish-summary"
          maxLength={1_000_000}
          onChange={(event) => setSummary(event.currentTarget.value)}
          placeholder="补充对本次变更的整体意见…（发布后作为一条 MR 评论追加）"
          rows={4}
          value={summary}
        />
        <p className="rv-review-meta">草稿与 GitLab 网页上的 Pending comments 是同一份，也可以到 GitLab 上继续。</p>
        {error ? (
          <p className="rv-composer-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="rv-dialog-foot">
          <button className="rv-btn rv-ghost" onClick={() => ref.current?.close()} type="button">
            继续评审
          </button>
          <button
            className="rv-btn rv-primary"
            disabled={!controls.publish.enabled || busy}
            onClick={() => void publish()}
            title={disabledTitle(controls.publish)}
            type="button"
          >
            {busy ? "正在发布…" : "全部发布"} <Icon name="arrow" />
          </button>
        </div>
      </div>
    </dialog>
  );
}
