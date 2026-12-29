import type { CredentialUsageReport } from "@ci-agent/shared";
import { useEffect, useState } from "react";

import { fetchCredentialUsage } from "../../api.ts";

const count = new Intl.NumberFormat("zh-CN");
const shanghai = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const PAGE_SIZE = 25;
const person = (username: string | null) => username ? `@${username}` : "未知使用人";

export function CredentialUsagePanel({ credentialId, onUnauthorized, taskPath }: {
  credentialId: string;
  onUnauthorized?: (error: unknown) => void;
  taskPath: (id: string) => string;
}) {
  const [dates, setDates] = useState<{ from: string; to: string }>();
  const [report, setReport] = useState<CredentialUsageReport>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void fetchCredentialUsage(credentialId, dates, controller.signal).then(result => {
      if (!controller.signal.aborted) setReport(result);
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      onUnauthorized?.(caught);
      setError(caught instanceof Error && caught.message ? caught.message : "加载用量明细失败");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [credentialId, dates, attempt, onUnauthorized]);

  return (
    <section className="cred-usage" data-testid="cred-usage-panel" aria-busy={loading}>
      {report && <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setDates({ from: String(data.get("from")), to: String(data.get("to")) });
      }}>
        日期
        <input name="from" type="date" aria-label="开始日期" defaultValue={report.from} required />
        至
        <input name="to" type="date" aria-label="结束日期" defaultValue={report.to} required />
        <button type="submit" className="btn" disabled={loading}>查询</button>
        <small>上海时间</small>
      </form>}
      {loading && <p className="cred-note" role="status">正在加载用量…</p>}
      {error && <p className="cred-note err" role="alert">
        {error} <button className="btn" type="button" onClick={() => setAttempt(value => value + 1)}>重试</button>
      </p>}
      {report && !loading && !error && <CredentialUsageDetails report={report} taskPath={taskPath} />}
    </section>
  );
}

export function CredentialUsageDetails({ report, taskPath }: {
  report: CredentialUsageReport;
  taskPath: (id: string) => string;
}) {
  const [selected, setSelected] = useState<string | null>();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const people = new Map<string | null, { tokens: number; tasks: number }>();
  for (const row of report.tasks) {
    const group = people.get(row.actorUsername) ?? { tokens: 0, tasks: 0 };
    group.tokens += row.totalTokens;
    group.tasks++;
    people.set(row.actorUsername, group);
  }
  const rows = selected === undefined ? report.tasks : report.tasks.filter(row => row.actorUsername === selected);
  const taskCount = new Set(report.tasks.map(row => row.taskId)).size;
  function select(username?: string | null) {
    setSelected(username === selected ? undefined : username);
    setLimit(PAGE_SIZE);
  }
  return (
    <>
      {report.tasks.length === 0 ? <p className="empty-hint">所选日期内暂无可归属到这条凭证的任务用量。</p> : <>
        <div className="cred-usage-heading">
          <strong>按使用人查看</strong>
          <span><b>{count.format(report.totalTokens)}</b> tokens　<small>{taskCount} 个任务</small></span>
        </div>
        <div className="cred-usage-people">
          {[...people].sort((a, b) => b[1].tokens - a[1].tokens).map(([username, group]) =>
            <button type="button" key={username ?? ""} aria-pressed={selected === username} onClick={() => select(username)}>
              <span>{person(username)}</span>
              <meter aria-hidden="true" min={0} max={report.totalTokens || 1} value={group.tokens} />
              <small>{group.tasks} 个任务</small>
              <b>{count.format(group.tokens)}</b>
            </button>)}
        </div>
        <div className="cred-usage-heading">
          <strong>{selected === undefined ? "全部任务" : `${person(selected)} 的任务`}</strong>
          {selected !== undefined && <button className="btn" type="button" onClick={() => select()}>查看全部</button>}
        </div>
        <table data-testid="cred-usage-tasks" aria-label="任务用量">
          <thead><tr><th>项目与任务</th><th>使用人</th><th>最近计量</th><th>Tokens</th></tr></thead>
          <tbody>{rows.slice(0, limit).map(row =>
            <tr key={`${row.taskId}:${row.actorUsername}`}>
              <td>
                {row.retained
                  ? <a href={taskPath(row.taskId)} target="_blank" rel="noreferrer">{[row.reference, row.title].filter(Boolean).join(" ") || "查看任务"}</a>
                  : "任务详情已清理"}
                <small title={row.taskId}>{row.projectPath} · {row.taskId.slice(0, 8)}</small>
              </td>
              <td>{person(row.actorUsername)}</td>
              <td><time dateTime={row.lastUsedAt}>{shanghai.format(new Date(row.lastUsedAt))}</time></td>
              <td>{count.format(row.totalTokens)}</td>
            </tr>)}</tbody>
        </table>
        {limit < rows.length && <button className="btn" type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>加载更多</button>}
      </>}
      {report.unallocatedTaskCount > 0 && <p className="cred-note">
        另有 {report.unallocatedTaskCount} 个历史任务涉及多条凭证，用量无法分摊，未计入合计。
      </p>}
      <p className="cred-note">仅统计可见项目已入账的任务用量。审批后执行的任务按审批人统计，其余按触发人统计。</p>
    </>
  );
}
