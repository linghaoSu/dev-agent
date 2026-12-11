import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError, fetchAxWorkerPools, type AxPoolWorker, type AxWorkerAssignment, type AxWorkerPool, type AxWorkerPoolsOverview } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { AxWorkerPoolScale } from "./AxWorkerPoolScale.tsx";

const blank = "—";
const workerTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const workerTimestampFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function durationSince(start: string, observed: string) {
  const elapsed = Date.parse(observed) - Date.parse(start);
  if (!Number.isFinite(elapsed) || elapsed < 0) return undefined;
  const minutes = Math.round(elapsed / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `约 ${hours} 小时 ${minutes % 60} 分钟` : minutes ? `约 ${minutes} 分钟` : "不到 1 分钟";
}

function WorkerAssignment({ assignment }: { assignment: AxWorkerAssignment }) {
  const { task, actorId } = assignment;
  const path = task?.projectPath || (task && `项目 #${task.projectId}`);
  const label = task?.mergeRequestIid ? `${path} !${task.mergeRequestIid}` : path;
  return (
    <div className="ax-worker-assignment">
      {task ? <Link className="ax-worker-task" to={`/tasks?task=${encodeURIComponent(task.id)}`}>{label}</Link>
        : <strong>{assignment.taskAccess === "hidden" ? "无权查看关联任务" : "AX 内部占用"}</strong>}
      <details>
        <summary>完整标识</summary>
        <dl>
          <div><dt>Actor</dt><dd><code>{actorId}</code></dd></div>
          {task?.executionId && <div><dt>执行</dt><dd><code>{task.executionId}</code></dd></div>}
          {task && <div><dt>任务</dt><dd><code>{task.id}</code></dd></div>}
          {task?.triggeredBy && <div><dt>触发者</dt><dd>{task.triggeredBy}</dd></div>}
        </dl>
      </details>
    </div>
  );
}

function AssignmentStart({ createdAt, observedAt }: { createdAt: string | null; observedAt: string }) {
  if (!createdAt) return <span className="pp-note">未记录</span>;
  const duration = durationSince(createdAt, observedAt);
  return (
    <div className="ax-worker-since">
      <span className="ax-worker-mobile-label">占用开始</span>
      <time dateTime={createdAt}>{workerTimestampFormatter.format(new Date(createdAt))}</time>
      {duration && <span>{duration}</span>}
    </div>
  );
}

function WorkerRows({ worker, observedAt }: { worker: AxPoolWorker; observedAt: string }) {
  const occupied = worker.assignmentCount > 0 || worker.assignments.length > 0;
  const draining = worker.state === "draining";
  const hasHiddenAssignments = worker.assignmentCount > worker.assignments.length;
  const assignments = hasHiddenAssignments ? [...worker.assignments, null] : worker.assignments;
  const status = occupied ? "占用" : worker.available ? "空闲" : draining ? "停止接单"
    : worker.ready === null ? "未知" : worker.ready ? "已激活" : "未激活";
  const rowSpan = Math.max(assignments.length, 1);
  const identity = <>
    <th role="rowheader" rowSpan={rowSpan} scope="rowgroup"><code>{worker.name}</code></th>
    <td role="cell" rowSpan={rowSpan}>
      <span className="ax-worker-state" data-tone={occupied || draining ? "warn" : worker.available ? "ok" : "neutral"}>{status}</span>
      {occupied && draining && <span className="ax-worker-state-note">停止接单</span>}
    </td>
  </>;
  return (
    <tbody role="rowgroup">
      {assignments.length ? assignments.map((assignment, index) => (
        <tr key={assignment?.actorId ?? "hidden"} role="row">
          {index === 0 && identity}
          <td className="ax-worker-assignee-cell" role="cell">
            {assignment ? <WorkerAssignment assignment={assignment} /> : <span className="pp-note">部分占用详情不可见</span>}
          </td>
          <td className={assignment ? "ax-worker-start-cell" : "ax-worker-no-assignment"} role="cell">
            {assignment ? <AssignmentStart createdAt={assignment.createdAt} observedAt={observedAt} /> : blank}
          </td>
        </tr>
      )) : <tr role="row">
        {identity}
        <td className="ax-worker-no-assignment" role="cell">{blank}</td>
        <td className="ax-worker-no-assignment" role="cell">{blank}</td>
      </tr>}
    </tbody>
  );
}

function WorkerPool({ pool, observedAt, readPending, readFailed, refresh, deny }: {
  pool: AxWorkerPool;
  observedAt: string;
  readPending: boolean;
  readFailed: boolean;
  refresh: () => void;
  deny: () => void;
}) {
  const metrics = [
    ["期望副本", pool.desiredReplicas], ["已注册", pool.registeredWorkers], ["就绪副本", pool.readyReplicas],
    ["可用 Worker", pool.freeWorkers], ["占用 Worker", pool.occupiedWorkers],
  ] as const;
  const missing = pool.desiredReplicas !== null && pool.readyReplicas !== null
    ? Math.max(0, pool.desiredReplicas - pool.readyReplicas) : null;
  const workers = [...pool.workers].sort((a, b) => Number(b.assignmentCount > 0) - Number(a.assignmentCount > 0));
  return (
    <section className="ax-worker-pool" aria-label={pool.name}>
      <div className="ax-worker-pool-head">
        <div><h4>{pool.name}</h4><p className="pp-note">{pool.namespace}</p></div>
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
      <AxWorkerPoolScale pool={pool} readPending={readPending} readFailed={readFailed} refresh={refresh} deny={deny} />
      {workers.length ? (
        <table aria-label={`${pool.name} Worker 列表`} className="ax-worker-table" role="table">
          <thead role="rowgroup"><tr role="row"><th scope="col">Worker</th><th scope="col">状态</th><th scope="col">当前占用</th><th scope="col">占用开始</th></tr></thead>
          {workers.map((worker) => <WorkerRows worker={worker} key={worker.id} observedAt={observedAt} />)}
        </table>
      ) : <p className="pp-note">{pool.registeredWorkers === 0 ? "暂无已注册 Worker。" : "暂无 Worker 明细。"}</p>}
    </section>
  );
}

export function AxWorkerPanel() {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<AxWorkerPoolsOverview>();
  const [error, setError] = useState<"denied" | "unavailable">();
  const [loading, setLoading] = useState(true);
  const read = useRef<AbortController | undefined>(undefined);
  const refresh = useCallback(() => {
    setLoading(true);
    setRevision((value) => value + 1);
  }, []);
  const deny = useCallback(() => {
    read.current?.abort();
    setResult(undefined);
    setError("denied");
    setLoading(false);
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    read.current = abort;
    setLoading(true);
    setError(undefined);
    void fetchAxWorkerPools(abort.signal).then(
      (overview) => {
        if (abort.signal.aborted) return;
        setResult(overview);
      },
      (caught: unknown) => {
        if (abort.signal.aborted) return;
        const denied = caught instanceof ApiError && (caught.status === 401 || caught.status === 403);
        if (denied) deny();
        else setError("unavailable");
      },
    ).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [deny, revision]);

  return (
    <section className="settings-section ax-worker-panel" id="ax-workers" aria-labelledby="ax-worker-heading">
      <div className="settings-label ax-worker-panel-head">
        <h3 id="ax-worker-heading">AX Worker</h3>
        <div>
          {result && error !== "denied" && <span className="pp-note">观测时间 <time dateTime={result.observedAt} title={workerTimestampFormatter.format(new Date(result.observedAt))}>{workerTimeFormatter.format(new Date(result.observedAt))}</time></span>}
          {error !== "denied" && <button className="text-button" disabled={loading} onClick={refresh} type="button">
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
        <WorkerPool key={pool.id} observedAt={result.observedAt} pool={pool}
          readPending={loading} readFailed={error === "unavailable"} refresh={refresh} deny={deny} />
      )) : <p className="pp-note">暂无 AX Worker 池。</p>)}
    </section>
  );
}
