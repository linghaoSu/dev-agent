import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { AxWorkerScaleError, increaseAxWorkerPool, type AxWorkerPool } from "../../api.ts";

type Draft = { base: number; limit: number; version: string; value: string };
type Receipt = { title: string; operationId?: string; accepted?: boolean };

export function AxWorkerPoolScale({ pool, readPending, readFailed, refresh, deny }: {
  pool: AxWorkerPool;
  readPending: boolean;
  readFailed: boolean;
  refresh: () => void;
  deny: () => void;
}) {
  const readUnavailable = readPending || readFailed;
  const [draft, setDraft] = useState<Draft>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [sending, setSending] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const field = useId();
  const { desiredReplicas, maxReplicas, scaleResourceVersion } = pool;
  const canEdit = pool.capabilities?.scale === true && desiredReplicas !== null
    && maxReplicas !== undefined && Boolean(scaleResourceVersion);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!canEdit) setDraft(undefined);
  }, [canEdit]);

  const target = draft && /^\d+$/.test(draft.value) ? Number(draft.value) : NaN;
  const valid = Boolean(draft && Number.isSafeInteger(target) && target > draft.base && target <= draft.limit);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !valid || !canEdit || readUnavailable || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setReceipt(undefined);
    try {
      const result = await increaseAxWorkerPool(pool, draft.version, target, controller.signal);
      if (controller.signal.aborted) return;
      setReceipt(result.state === "accepted"
        ? { title: `扩容目标已受理 · ${draft.base} → ${result.desiredReplicas}`, operationId: result.operationId, accepted: true }
        : { title: "目标副本已是该值" });
    } catch (caught) {
      if (controller.signal.aborted) return;
      const failure = caught instanceof AxWorkerScaleError ? caught : undefined;
      if (failure?.status === 401 || failure?.status === 403) {
        controller.abort();
        deny();
        return;
      }
      const title = failure?.status === 409 ? "Worker 池已更新，请按最新状态重新提交。"
        : failure?.status === 400 || failure?.status === 404 ? "暂无法提交此目标，请刷新后查看。"
          : "暂无法确认扩容是否受理，请查看刷新后的副本数。";
      setReceipt({ title, operationId: failure?.operationId });
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) {
        setSending(false);
        setDraft(undefined);
        refresh();
      }
    }
  }

  const open = () => {
    if (desiredReplicas === null || maxReplicas === undefined || !scaleResourceVersion) return;
    setDraft({ base: desiredReplicas, limit: maxReplicas, version: scaleResourceVersion, value: String(desiredReplicas) });
  };

  return (
    <>
      {canEdit && desiredReplicas !== null && maxReplicas !== undefined && (
        <div className="ax-worker-scale-action">
          {!draft && <button className="text-button" disabled={readUnavailable || desiredReplicas >= maxReplicas}
            onClick={open} type="button">扩容</button>}
          <p className="pp-note">{desiredReplicas >= maxReplicas ? `已达上限 ${maxReplicas} 个副本。` : "暂不支持安全缩容，无法保证只移除空闲 Worker。"}</p>
        </div>
      )}
      {canEdit && draft && (
        <form className="ax-worker-scale-editor" onSubmit={(event) => void submit(event)}>
          <label htmlFor={field}>目标副本</label>
          <div className="ax-worker-scale-field">
            <input aria-describedby={`${field}-help`} disabled={sending || readUnavailable} id={field} inputMode="numeric"
              onChange={({ currentTarget }) => setDraft({ ...draft, value: currentTarget.value })} type="number" value={draft.value} />
            <span id={`${field}-help`}>当前期望 {draft.base}，可增加至 {draft.limit} 个副本。</span>
          </div>
          {!valid && draft.value !== String(draft.base) && (
            <p className="pp-note" role="status">请输入 {draft.base + 1} 至 {draft.limit} 之间的整数。</p>
          )}
          <div className="ax-worker-scale-actions">
            <button className="text-button" disabled={sending} onClick={() => setDraft(undefined)} type="button">取消</button>
            <button className="text-button primary-button" disabled={!valid || sending || readUnavailable} type="submit">
              {sending ? "提交中…" : "提交扩容"}
            </button>
          </div>
        </form>
      )}
      {receipt && <div className="ax-worker-scale-receipt" role="status">
        <strong>{receipt.title}</strong>
        {receipt.accepted && <p className="pp-note">{readPending ? "正在刷新副本状态…"
          : readFailed ? "本次无法核对最新就绪副本数。"
            : pool.readyReplicas === null ? "暂未观测到就绪副本数。"
              : `当前观测到 ${pool.readyReplicas} 个就绪副本。`}</p>}
        {receipt.operationId && <p className="pp-note">操作编号 <code>{receipt.operationId}</code></p>}
      </div>}
    </>
  );
}
