import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError, fetchWorkerPool, stopWorkerAssignment, type WorkerAssignment, type WorkerPool } from "../api.ts";
import { ConfigRow } from "./ConfigRow.tsx";
import { formatTimestamp } from "./shared.ts";
import { InlineNotice } from "./ui/inline-notice.tsx";

function resources(request: WorkerAssignment["request"]) {
  return request ? `${request.cpuMillicores}m CPU · ${Math.floor(request.memoryBytes / 2 ** 20)} MiB` : "待确认";
}

function target(row: WorkerAssignment) {
  const { projectPath, mergeRequestIid, trigger, owner } = row.task;
  return `${projectPath}${mergeRequestIid ? ` !${mergeRequestIid}` : ""} · ${row.sessionId ? "终端会话" : trigger}${owner ? ` · @${owner}` : ""}`;
}

export function WorkerDetails({ snapshot, busy, onStop }: {
  snapshot: WorkerPool; busy: boolean; onStop: (entry: WorkerAssignment) => void;
}) {
  const { pool, workers, stale, observedAt } = snapshot;
  return <>
    <ConfigRow label={pool.name} value={`就绪 ${pool.readyReplicas} / 目标 ${pool.desiredReplicas} · 采集于 ${formatTimestamp(observedAt)}`} />
    {stale && <p role="alert">快照已过期，请刷新后再操作。</p>}
    {workers.map(worker => (
      <div key={worker.uid}>
        <ConfigRow label={worker.node} title={worker.name}
          value={`${worker.state.replace("WORKER_STATE_", "")} · ${worker.allocated.actors} 个 Actor`} />
        <ConfigRow label="总容量" value={resources(worker.capacity)} />
        <ConfigRow label="已分配" value={resources(worker.allocated)} />
        <ConfigRow label="可用" value={resources(stale ? null : worker.available)} />
        {!stale && worker.available && worker.templates.length > 0 && <details>
          <summary>可新增 Actor 估算（各模板共享余量）</summary>
          {worker.templates.map(template =>
            <ConfigRow key={template.name} label={template.name} value={`${resources(template.request)} · ${template.slots ?? "未知"} 个`} />)}
        </details>}
        {!stale && worker.assignments.length > 0 && <ul className="binding-list admin-creds-list">
          {worker.assignments.map(entry => (
            <li key={entry.runId} className="binding-item">
              <div>
                <Link to={`/tasks?scope=all&task=${encodeURIComponent(entry.task.id)}`}>{target(entry)}</Link>
                <p className="admin-creds-note" title={entry.actorUid}>
                  Actor {entry.actorUid.slice(0, 8)} · {resources(entry.request)} · 创建于 {formatTimestamp(entry.createdAt)}
                </p>
              </div>
              {entry.stopKey && <button type="button" className="btn btn-danger"
                disabled={busy} onClick={() => onStop(entry)}>{entry.sessionId ? "关闭会话" : "终止任务"}</button>}
            </li>
          ))}
        </ul>}
        {!stale && worker.allocated.actors > worker.assignments.length &&
          <p className="admin-creds-note">仅展示已核实且有权查看的占用。</p>}
      </div>
    ))}
  </>;
}

export function WorkerAssignments() {
  const [snapshot, setSnapshot] = useState<WorkerPool | null>();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const stopping = useRef(false);
  const reload = () => setRefresh(current => current + 1);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const result = await fetchWorkerPool(controller.signal);
        if (controller.signal.aborted) return;
        setSnapshot(result);
        setFailure("");
        if (!result) return;
      } catch {
        if (controller.signal.aborted) return;
        setSnapshot(undefined);
        setFailure("无法读取 Worker 快照，请稍后刷新。");
      }
      timer = window.setTimeout(reload, 30_000);
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [refresh, busy]);

  async function stop(entry: WorkerAssignment) {
    if (stopping.current || !entry.stopKey || !window.confirm(
      `确认${entry.sessionId ? "关闭会话" : "终止任务"}？\n${target(entry)}\nActor ${entry.actorUid}\n正在执行的操作将被中断。`)) return;
    stopping.current = true;
    setBusy(true);
    setNotice("");
    try {
      await stopWorkerAssignment(entry.stopKey);
      setNotice("已提交终止请求，等待释放占用。");
    } catch (error) {
      setNotice(error instanceof ApiError ? error.message : "无法确认终止结果，请刷新后核对。");
    } finally {
      setSnapshot(undefined);
      stopping.current = false;
      setBusy(false);
      reload();
    }
  }

  if (snapshot === null || (!snapshot && !failure && !notice)) return null;
  return <div className="settings-card admin-creds">
    <div className="settings-label">
      <h3>Worker 占用</h3>
      <button className="btn" type="button" disabled={busy} onClick={reload}>刷新占用</button>
    </div>
    {failure && <InlineNotice title="加载失败" tone="error">{failure}</InlineNotice>}
    {notice && <p role="status">{notice}</p>}
    {snapshot && <WorkerDetails snapshot={snapshot} busy={busy} onStop={stop} />}
  </div>;
}
