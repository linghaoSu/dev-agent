import { useEffect, useRef, useState } from "react";
import type { DiffFile } from "@ci-agent/shared";
import { ApiError } from "../../api.ts";
import { Icon } from "./icons.tsx";
import { useModalDialog } from "./Dialogs.tsx";
import { questionAnchorLabel, listPrivateQuestions, postPrivateQuestion, questionAttempt, sameQuestionRevision, type QuestionAttempt, type QuestionRevision, type QuestionSelection } from "./private-questions.ts";

const labels = { PENDING: "等待处理", RUNNING: "正在回答", COMPLETED: "已回答", FAILED: "提问失败", CANCELLED: "已取消" };

export function PrivateReviewQuestions({ viewId, revision, open, selection, files, onClose }: {
  viewId: string;
  revision: QuestionRevision | null;
  open: boolean;
  selection: QuestionSelection | null;
  files: ReadonlyMap<string, DiffFile>;
  onClose: () => void;
}) {
  const ref = useModalDialog(open, onClose);
  const [draft, setDraft] = useState<{ selectionKey: string; text: string } | null>(null);
  const [questions, setQuestions] = useState<Awaited<ReturnType<typeof listPrivateQuestions>>>([]);
  const [loadError, setLoadError] = useState<"retrying" | "stopped" | null>(null);
  const [error, setError] = useState("");
  const [staleRevision, setStaleRevision] = useState<QuestionRevision | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const attempt = useRef<QuestionAttempt | null>(null);
  const selectionKey = JSON.stringify(selection);
  const text = draft?.selectionKey === selectionKey ? draft.text : "";
  useEffect(() => {
    attempt.current = null;
    setError("");
  }, [selectionKey]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let retryDelay = 4000;
    const load = async () => {
      try {
        const rows = await listPrivateQuestions(viewId, controller.signal);
        if (controller.signal.aborted) return;
        setQuestions(rows);
        setLoadError(null);
        retryDelay = 4000;
        if (rows.some(({ status }) => status === "PENDING" || status === "RUNNING") ||
            (submitted && !rows.some(({ id }) => id === submitted))) timer = window.setTimeout(load, 4000);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status < 500 && failure.status !== 429) {
          setQuestions([]);
          setLoadError("stopped");
          return;
        }
        setLoadError("retrying");
        timer = window.setTimeout(load, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [open, viewId, submitted]);

  const unavailable = selection !== null &&
    (!sameQuestionRevision(selection, revision) || sameQuestionRevision(selection, staleRevision));
  const send = async () => {
    if (!selection || unavailable || busy || !text.trim()) return;
    const question = text.trim();
    const key = JSON.stringify([selectionKey, question]);
    setBusy(true);
    setError("");
    try {
      attempt.current = questionAttempt(attempt.current, key);
      const { id } = attempt.current;
      setSubmitted(await postPrivateQuestion(viewId, selection, question, id));
      if (attempt.current?.id === id) {
        setDraft(null);
        attempt.current = null;
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.reason === "review_view_stale") setStaleRevision(selection);
      else setError("提交失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog aria-label="私有提问" className="rv-question-dialog" ref={ref}>
      {open ? <>
        <div className="rv-dialog-head">
          <h2><Icon name="lock" />私有提问</h2>
          <button aria-label="关闭私有提问" className="rv-icon-btn" onClick={onClose} type="button">
            <Icon name="close" />
          </button>
        </div>
        <div className="rv-dialog-body">
          {!selection && questions.length === 0 && !loadError && !submitted &&
            <p>在差异中选择代码行，再点击「询问 Agent」。</p>}
          {selection && <form className="rv-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
            <div className="rv-composer-anchor">
              <code className="rv-mono">{selection.label}</code>
              <code className="rv-question-sha">HEAD {selection.headSha}</code>
            </div>
            {unavailable && <p role="status">此审查版本已不可提问。草稿保留在这里。</p>}
            <div className="rv-composer-editor">
              <textarea aria-label="问题" maxLength={4000} onChange={event => {
                attempt.current = null;
                setDraft({ selectionKey, text: event.target.value });
              }} placeholder="针对所选代码行提问…" readOnly={busy} rows={4} value={text} />
            </div>
            {error && <p className="rv-composer-error" role="alert">{error}</p>}
            <div className="rv-composer-footer">
              <div className="rv-composer-buttons">
                <span>仅自己可见</span>
                <button className="rv-btn rv-primary" disabled={unavailable || busy || !text.trim()} type="submit">提交私有提问</button>
              </div>
            </div>
          </form>}
          {loadError === "retrying" && <p role="status">暂时无法读取私有提问，正在重试。</p>}
          {loadError === "stopped" && <p role="status">无法读取私有提问。关闭后重新打开可重试。</p>}
          {submitted && !questions.some(({ id }) => id === submitted) && <p role="status">等待处理</p>}
          {questions.length > 0 && <h3>提问记录</h3>}
          {questions.map(question => (
            <section className="rv-discussion" key={question.id}>
              <div className="rv-discussion-head">
                <code>{questionAnchorLabel(files.get(question.fileId), question.fileId, question.anchor)}</code>
                <span className="rv-question-status" data-status={question.status}>{labels[question.status]}</span>
              </div>
              <div className="rv-discussion-body">
                <strong>我的问题</strong>
                <p>{question.question}</p>
              </div>
              {question.answer && <div className="rv-discussion-body">
                <strong>Agent 回答</strong>
                <p>{question.answer}</p>
              </div>}
            </section>
          ))}
        </div>
      </> : null}
    </dialog>
  );
}
