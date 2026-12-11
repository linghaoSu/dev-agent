import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError, fetchAxWorkerPools, type AxPoolWorker, type AxWorkerAssignment, type AxWorkerPool } from "../../api.ts";
import { formatTimestamp } from "../../components/shared.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";

const blank = "—";

function durationSince(start: string, observed: string) {
  const elapsed = Date.parse(observed) - Date.parse(start);
  if (!Number.isFinite(elapsed) || elapsed < 0) return undefined;
  const minutes = Math.round(elapsed / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `约 ${hours} 小时 ${minutes % 60} 分钟` : minutes ? `约 ${minutes} 分钟` : "不到 1 分钟";
}

function WorkerAssignment({ assignment, observedAt }: { assignment: AxWorkerAssignment; observedAt: string }) {
  const { task, actorId, executionId, createdAt } = assignment;
  const path = task?.projectPath || (task && `项目 #${task.projectId}`);
  const label = task?.mergeRequestIid ? `${path} !${task.mergeRequestIid}` : path;
  const duration = createdAt && durationSince(createdAt, observedAt);
  return (
    <div className="ax-worker-assignment">
      {task ? <Link className="ax-worker-task" to={`/tasks?task=${encodeURIComponent(task.id)}`}>{label}</Link>
        : <strong>{assignment.taskAccess === "hidden" ? "无权查看关联任务" : "AX 内部占用"}</strong>}
      {createdAt && <div className="ax-worker-since">
        <span>占用开始</span> <time dateTime={createdAt}>{formatTimestamp(createdAt)}</time> {duration}
      </div>}
      <details>
        <summary>完整标识</summary>
        <dl>
          <div><dt>Actor</dt><dd><code>{actorId}</code></dd></div>
          {executionId && <div><dt>执行</dt><dd><code>{executionId}</code></dd></div>}
          {task && <div><dt>任务</dt><dd><code>{task.id}</code></dd></div>}
          {task?.triggeredBy && <div><dt>触发者</dt><dd>{task.triggeredBy}</dd></div>}
        </dl>
      </details>
    </div>
  );
}

function WorkerRow({ worker, observedAt }: { worker: AxPoolWorker; observedAt: string }) {
  const occupied = worker.assignmentCount > 0 || worker.assignments.length > 0;
  const draining = worker.state === "draining";
  const status = occupied ? "占用" : worker.available ? "空闲" : draining ? "停止接单"
    : worker.ready === null ? "未知" : worker.ready ? "已激活" : "未激活";
  return (
    <tr role="row">
      <th role="rowheader" scope="row"><code>{worker.name}</code></th>
      <td role="cell">
        <span className="ax-worker-state" data-tone={occupied || draining ? "warn" : worker.available ? "ok" : "neutral"}>{status}</span>
        {occupied && draining && <span className="ax-worker-state-note">停止接单</span>}
      </td>
      <td role="cell" className={!occupied ? "ax-worker-no-assignment" : undefined}>
        {worker.assignments.map((assignment) => (
          <WorkerAssignment assignment={assignment} key={assignment.actorId} observedAt={observedAt} />
        ))}
        {worker.assignmentCount > worker.assignments.length && <p className="pp-note">部分占用详情不可见</p>}
        {!occupied && <span aria-hidden="true">{blank}</span>}
      </td>
    </tr>
  );
}

function WorkerPool({ pool, observedAt }: { pool: AxWorkerPool; observedAt: string }) {
  const occupiedCount = pool.occupiedWorkers === undefined && pool.workers.length === pool.registeredWorkers
    ? pool.workers.filter((worker) => worker.assignmentCount > 0).length
    : pool.occupiedWorkers;
  const metrics = [
    ["期望副本", pool.desiredReplicas], ["已注册", pool.registeredWorkers], ["就绪副本", pool.readyReplicas],
    ["可用 Worker", pool.freeWorkers], ["占用 Worker", occupiedCount],
  ] as const;
  const missing = pool.desiredReplicas !== null && pool.readyReplicas !== null
    ? Math.max(0, pool.desiredReplicas - pool.readyReplicas) : null;
  const workers = [...pool.workers].sort((a, b) => Number(b.assignmentCount > 0) - Number(a.assignmentCount > 0));
  return (
    <section className="ax-worker-pool" aria-label={pool.name}>
      <div className="ax-worker-pool-head">
        <h4>{pool.name}</h4>
        <div>
          <dl className="ax-worker-metrics">
            {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? blank}</dd></div>)}
          </dl>
          {Boolean(missing) && <p className="pp-note">离期望还有 {missing} 个副本未就绪。</p>}
          <p className="pp-note">
            AX 可调度 {pool.schedulableWorkers ?? blank} 个。可用指能接收新分配的空闲 Worker，具体任务仍受调度条件限制。
          </p>
        </div>
      </div>
      {workers.length ? (
        <table aria-label={`${pool.name} Worker 列表`} className="ax-worker-table" role="table">
          <thead role="rowgroup"><tr role="row"><th scope="col">Worker</th><th scope="col">状态</th><th scope="col">当前占用</th></tr></thead>
          <tbody role="rowgroup">{workers.map((worker) => <WorkerRow worker={worker} key={worker.id} observedAt={observedAt} />)}</tbody>
        </table>
      ) : <p className="pp-note">{pool.registeredWorkers === 0 ? "暂无已注册 Worker。" : "暂无 Worker 明细。"}</p>}
    </section>
  );
}

export function AxWorkerPanel() {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ pools: AxWorkerPool[]; observedAt: string }>();
  const [error, setError] = useState<"denied" | "unavailable">();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError(undefined);
    void fetchAxWorkerPools(abort.signal).then(
      (overview) => {
        if (abort.signal.aborted) return;
        setResult({ pools: overview.pools, observedAt: overview.observedAt ?? new Date().toISOString() });
      },
      (caught: unknown) => {
        if (abort.signal.aborted) return;
        const denied = caught instanceof ApiError && (caught.status === 401 || caught.status === 403);
        setError(denied ? "denied" : "unavailable");
        if (denied) setResult(undefined);
      },
    ).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [revision]);

  return (
    <section className="settings-section ax-worker-panel" id="ax-workers" aria-labelledby="ax-worker-heading">
      <div className="settings-label ax-worker-panel-head">
        <h3 id="ax-worker-heading">AX Worker</h3>
        <div>
          {result && error !== "denied" && <span className="pp-note">观测时间 <time dateTime={result.observedAt}>{formatTimestamp(result.observedAt)}</time></span>}
          {error !== "denied" && <button className="text-button" disabled={loading} onClick={() => setRevision((value) => value + 1)} type="button">
            <RefreshCw aria-hidden="true" size={14} />刷新
          </button>}
        </div>
      </div>
      {error && <InlineNotice tone={error === "denied" ? "info" : "warning"}>
        {error === "denied" ? "当前账号无权查看 AX Worker。"
          : result ? "刷新失败，正在显示上次读取的状态。" : "暂无法读取 AX Worker 池。"}
      </InlineNotice>}
      {loading && !result && <p className="pp-note" role="status">正在读取 AX Worker 池…</p>}
      {error !== "denied" && result && (result.pools.length ? result.pools.map((pool) => (
        <WorkerPool key={pool.id} observedAt={result.observedAt} pool={pool} />
      )) : <p className="pp-note">暂无 AX Worker 池。</p>)}
    </section>
  );
}
