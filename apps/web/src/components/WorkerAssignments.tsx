import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import {
  ApiError,
  fetchSubstrateCapacity,
  fetchWorkerPool,
  saveSubstrateCapacity,
  stopWorkerAssignment,
  type SubstrateCapacity,
  type WorkerAssignment,
  type WorkerPool,
} from "../api.ts";
import { formatTimestamp } from "./shared.ts";
import { InlineNotice } from "./ui/inline-notice.tsx";

const GIB = 1024 ** 3;

function resources(request: WorkerAssignment["request"]) {
  if (!request) return "待确认";
  const cpu = request.cpuMillicores === null ? "不限 CPU" : `${request.cpuMillicores}m CPU`;
  const mem = request.memoryBytes === null ? "不限内存" : `${Math.floor(request.memoryBytes / 2 ** 20)} MiB`;
  return `${cpu} · ${mem}`;
}

function Capacity({ used, total }: { used: number; total: number }) {
  return <><span>{used.toLocaleString()} / {total.toLocaleString()}</span>
    {total > 0 && <meter aria-hidden="true" max={total} value={used} />}</>;
}

function target(row: WorkerAssignment) {
  const { projectPath, mergeRequestIid, trigger, owner } = row.task;
  return `${projectPath}${mergeRequestIid ? ` !${mergeRequestIid}` : ""} · ${row.sessionId ? "终端会话" : trigger}${owner ? ` · @${owner}` : ""}`;
}

export function WorkerDetails({ snapshot, busy, onStop }: {
  snapshot: WorkerPool; busy: boolean; onStop: (entry: WorkerAssignment) => void;
}) {
  const { pool, workers, stale, observedAt } = snapshot;
  const [selected, setSelected] = useState("");
  return <>
    <div className="runtime-line runtime-note">
      <strong className={!stale && pool.readyReplicas === pool.desiredReplicas && pool.readyReplicas ? "runtime-active" : undefined}>{pool.readyReplicas} / {pool.desiredReplicas} 就绪</strong>
      <span>{pool.name} · {formatTimestamp(observedAt)} 采集</span>
    </div>
    {stale && <p role="alert" className="runtime-note">快照已过期，请刷新后再操作。</p>}
    {!workers.length ? <p className="runtime-note">本次快照没有 Worker。</p> : <div className="runtime-table">
      <table aria-label="Worker 占用">
        <colgroup>{[22, 14, 11, 21, 21, 11].map((width, i) => <col key={i} style={{ width: width + "%" }} />)}</colgroup>
        <thead><tr>
          <th scope="col">工作节点</th><th scope="col">状态</th><th scope="col">Actor</th>
          <th scope="col">CPU · 已分配 / 总量 (m)</th><th scope="col">内存 · 已分配 / 总量 (MiB)</th><th scope="col">占用</th>
        </tr></thead>
        <tbody>{workers.map(worker => {
          const open = worker.uid === selected;
          const state = worker.state.replace("WORKER_STATE_", "");
          const node = worker.node || worker.name;
          return <Fragment key={worker.uid}>
            <tr data-expanded={open}>
              <th scope="row" title={node}><span className="runtime-compact">{node}</span></th>
              <td><span className={!stale && state === "ACTIVE" ? "runtime-active" : undefined}>{state}</span></td>
              <td>{worker.allocated.actors} 个 Actor</td>
              <td><Capacity used={worker.allocated.cpuMillicores} total={worker.capacity.cpuMillicores} /></td>
              <td><Capacity used={Math.floor(worker.allocated.memoryBytes / 2 ** 20)} total={Math.floor(worker.capacity.memoryBytes / 2 ** 20)} /></td>
              <td><button className="btn" type="button" aria-expanded={open} aria-controls={"worker-" + worker.uid}
                aria-label={node + (open ? " 收起" : " 查看")} onClick={() => setSelected(open ? "" : worker.uid)}>{open ? "收起" : "查看"}</button></td>
            </tr>
            <tr id={"worker-" + worker.uid} hidden={!open}><td colSpan={6}>
              <div className="runtime-line"><strong>{node} · {worker.name}</strong><span>可用 · {resources(stale ? null : worker.available)}</span></div>
              {!stale && worker.available && worker.templates.length > 0 && <details>
                <summary>可新增 Actor 估算（各模板共享余量）</summary>
                {worker.templates.map(template => <div className="runtime-line" key={template.name}>
                  <span>{template.name}</span><span>{resources(template.request)} · {template.slots ?? "未知"} 个</span>
                </div>)}
              </details>}
              {!stale && worker.assignments.map(entry => <div key={entry.runId} className="runtime-line">
                <div>
                  <Link to={`/tasks?scope=all&task=${encodeURIComponent(entry.task.id)}`}>{target(entry)}</Link>
                  <small title={entry.actorUid}>Actor {entry.actorUid.slice(0, 8)} · {resources(entry.request)} · 创建于 {formatTimestamp(entry.createdAt)}</small>
                </div>
                {entry.stopKey && <button type="button" className="btn btn-danger"
                  disabled={busy} onClick={() => onStop(entry)}>{entry.sessionId ? "关闭会话" : "终止任务"}</button>}
              </div>)}
              {!stale && !worker.allocated.actors && !worker.assignments.length && <small>此 Worker 当前没有占用。</small>}
              {!stale && worker.allocated.actors > worker.assignments.length && <small>仅展示已核实且有权查看的占用。</small>}
            </td></tr>
          </Fragment>;
        })}</tbody>
      </table>
    </div>}
  </>;
}

function SubstrateCapacityEditor({ onUpdated }: { onUpdated: () => void }) {
  const [state, setState] = useState<SubstrateCapacity | null | undefined>(undefined);
  const [cpuUnlimited, setCpuUnlimited] = useState(false);
  const [cpuCores, setCpuCores] = useState("4");
  const [memUnlimited, setMemUnlimited] = useState(false);
  const [memGib, setMemGib] = useState("8");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  const syncForm = (data: SubstrateCapacity) => {
    setState(data);
    setCpuUnlimited(data.effective.cpuMillicores === null);
    setCpuCores(data.effective.cpuMillicores === null ? "4" : String(Number((data.effective.cpuMillicores / 1000).toFixed(2))));
    setMemUnlimited(data.effective.memoryBytes === null);
    setMemGib(data.effective.memoryBytes === null ? "8" : String(Number((data.effective.memoryBytes / GIB).toFixed(2))));
  };

  useEffect(() => {
    const controller = new AbortController();
    void fetchSubstrateCapacity(controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        if (!data) setState(null);
        else syncForm(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setState(null);
      });
    return () => controller.abort();
  }, []);

  if (!state) return null;

  async function handleSave() {
    const parsedCpu = cpuUnlimited ? null : Math.round(Number(cpuCores) * 1000);
    const parsedMem = memUnlimited ? null : Math.round(Number(memGib) * GIB);
    if (parsedCpu !== null && (!Number.isSafeInteger(parsedCpu) || parsedCpu <= 0)) {
      setMessage("CPU 核数必须为正数。");
      return;
    }
    if (parsedMem !== null && (!Number.isSafeInteger(parsedMem) || parsedMem < 256 * 1024 * 1024)) {
      setMessage("内存配额不能小于 0.25 GiB。");
      return;
    }
    setSaving(true);
    setMessage("");
    try {
      const updated = await saveSubstrateCapacity({ cpuMillicores: parsedCpu, memoryBytes: parsedMem });
      syncForm(updated);
      setMessage("已保存，新启动的 Substrate 任务立即生效。");
      onUpdated();
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : "保存单 Actor 配额失败。");
    } finally {
      setSaving(false);
    }
  }

  async function handleReset() {
    setSaving(true);
    setMessage("");
    try {
      const updated = await saveSubstrateCapacity({ reset: true });
      syncForm(updated);
      setMessage("已恢复部署默认配额。");
      onUpdated();
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : "恢复默认配额失败。");
    } finally {
      setSaving(false);
    }
  }

  return <div className="runtime-surface" data-testid="substrate-capacity-editor" style={{ marginTop: 12 }}>
    <div className="runtime-line">
      <strong>单 Actor 资源配额</strong>
      <span>当前生效：{resources(state.effective)}（默认：{resources(state.defaults)}）</span>
    </div>
    <div className="runtime-line" style={{ gap: 16, flexWrap: "wrap", marginTop: 8 }}>
      <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <input
          type="checkbox"
          checked={cpuUnlimited}
          disabled={saving}
          onChange={event => setCpuUnlimited(event.target.checked)}
        />
        <span>CPU 不限制</span>
      </label>
      {!cpuUnlimited && <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <span>CPU (核)</span>
        <input
          type="number"
          min="0.5"
          max="64"
          step="0.5"
          value={cpuCores}
          disabled={saving}
          onChange={event => setCpuCores(event.target.value)}
          style={{ width: 80 }}
        />
      </label>}
      <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <input
          type="checkbox"
          checked={memUnlimited}
          disabled={saving}
          onChange={event => setMemUnlimited(event.target.checked)}
        />
        <span>内存不限制</span>
      </label>
      {!memUnlimited && <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <span>内存 (GiB)</span>
        <input
          type="number"
          min="0.5"
          max="256"
          step="1"
          value={memGib}
          disabled={saving}
          onChange={event => setMemGib(event.target.value)}
          style={{ width: 80 }}
        />
      </label>}
      <div style={{ display: "inline-flex", gap: 8 }}>
        <button className="btn btn-primary" type="button" disabled={saving} onClick={handleSave}>保存配额</button>
        {state.override && <button className="btn" type="button" disabled={saving} onClick={handleReset}>恢复默认</button>}
      </div>
    </div>
    <div className="runtime-note" style={{ marginTop: 6 }}>
      保存后对新启动的 Substrate 任务立即生效，不影响正在运行的任务。
    </div>
    {message && <div className="runtime-note" role="status" style={{ marginTop: 4 }}>{message}</div>}
  </div>;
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

  return <section className="runtime-panel" id="system-workers" tabIndex={-1}>
    <div className="runtime-heading">
      <h3>Worker 占用</h3>
      <button className="btn" type="button" disabled={busy} onClick={reload}>刷新占用</button>
    </div>
    <div className="runtime-surface">
      {!failure && (snapshot === null || (snapshot === undefined && !notice)) && <p className="runtime-note">{snapshot === null ? "此部署尚未配置 Worker 池。" : "正在读取 Worker 快照…"}</p>}
      {failure && <InlineNotice title="加载失败" tone="error">{failure}</InlineNotice>}
      {notice && <p className="runtime-note" role="status">{notice}</p>}
      {snapshot && <WorkerDetails snapshot={snapshot} busy={busy} onStop={stop} />}
    </div>
    <SubstrateCapacityEditor onUpdated={reload} />
  </section>;
}
