import type { CredentialUsageReport } from "@ci-agent/shared";
import { useEffect, useState } from "react";

import { fetchCredentialUsage } from "../../api.ts";

const count = new Intl.NumberFormat("zh-CN");
const shanghai = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const PAGE_SIZE = 25;
type UsageRow = CredentialUsageReport["tasks"][number];
function person({ actorUsername, actorGitlabUserId }: UsageRow) {
  if (actorUsername) return `@${actorUsername}`;
  return actorGitlabUserId ? `GitLab ID ${actorGitlabUserId}` : "未知使用人";
}
function actorKey(row: UsageRow) {
  return row.actorGitlabUserId ?? person(row);
}

export function CredentialUsagePanel({ credentialId, onUnauthorized, taskPath }: {
  credentialId: string;
  onUnauthorized?: (error: unknown) => void;
  taskPath: (id: string) => string;
}) {
  const [query, setQuery] = useState<{ dates?: { from: string; to: string } }>({});
  const [report, setReport] = useState<CredentialUsageReport>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void fetchCredentialUsage(credentialId, query.dates, controller.signal).then(result => {
      if (!controller.signal.aborted) setReport(result);
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      onUnauthorized?.(caught);
      setError(caught instanceof Error && caught.message ? caught.message : "加载用量明细失败");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [credentialId, query, onUnauthorized]);

  return (
    <section className="cred-usage" data-testid="cred-usage-panel" aria-busy={loading}>
      {report && <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setQuery({ dates: { from: String(data.get("from")), to: String(data.get("to")) } });
      }}>
        日期
        <input name="from" type="date" aria-label="开始日期" defaultValue={report.from} required disabled={loading} />
        至
        <input name="to" type="date" aria-label="结束日期" defaultValue={report.to} required disabled={loading} />
        <button type="submit" className="btn" disabled={loading}>{error ? "重新查询" : "查询"}</button>
        <small>上海时间</small>
      </form>}
      {loading && <p className="cred-note" role="status">正在加载用量…</p>}
      {error && <p className="cred-note err" role="alert">
        {error} {!report && <button className="btn" type="button" onClick={() => setQuery({})}>重试</button>}
      </p>}
      {report && !loading && !error && <CredentialUsageDetails report={report} taskPath={taskPath} />}
    </section>
  );
}

export function CredentialUsageDetails({ report, taskPath }: {
  report: CredentialUsageReport;
  taskPath: (id: string) => string;
}) {
  const [selected, setSelected] = useState<number | string>();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const people = new Map<number | string, { name: string; tokens: number; tasks: number }>();
  const nameCounts = new Map<string, number>();
  for (const row of report.tasks) {
    const key = actorKey(row);
    let group = people.get(key);
    if (!group) {
      const name = person(row);
      group = { name, tokens: 0, tasks: 0 };
      people.set(key, group);
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
    group.tokens += row.totalTokens;
    group.tasks++;
  }
  // A renamed GitLab account can leave the same cached username on two different IDs.
  function label(key: number | string) {
    const name = people.get(key)!.name;
    return typeof key === "number" && nameCounts.get(name)! > 1 ? `${name} (ID ${key})` : name;
  }
  const rows = selected === undefined ? report.tasks : report.tasks.filter(row => actorKey(row) === selected);
  const taskCount = new Set(report.tasks.map(row => row.taskId)).size;
  function select(key?: number | string) {
    setSelected(key === selected ? undefined : key);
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
          {[...people].sort((a, b) => b[1].tokens - a[1].tokens).map(([key, group]) =>
            <button type="button" key={key} aria-pressed={selected === key} onClick={() => select(key)}>
              <span>{label(key)}</span>
              <meter aria-hidden="true" min={0} max={report.totalTokens || 1} value={group.tokens} />
              <small>{group.tasks} 个任务</small>
              <b>{count.format(group.tokens)}</b>
            </button>)}
        </div>
        <div className="cred-usage-heading">
          <strong>{selected === undefined ? "全部任务" : `${label(selected)} 的任务`}</strong>
          {selected !== undefined && <button className="btn" type="button" onClick={() => select()}>查看全部</button>}
        </div>
        <table data-testid="cred-usage-tasks" aria-label="任务用量">
          <thead><tr><th>项目与任务</th><th>使用人</th><th>最近计量</th><th>Tokens</th></tr></thead>
          <tbody>{rows.slice(0, limit).map(row =>
            <tr key={`${row.taskId}:${actorKey(row)}`}>
              <td>
                {row.retained
                  ? <a href={taskPath(row.taskId)} target="_blank" rel="noreferrer">{[row.reference, row.title].filter(Boolean).join(" ") || "查看任务"}</a>
                  : "任务详情已清理"}
                <small title={row.taskId}>{row.projectPath} · {row.taskId.slice(0, 8)}</small>
              </td>
              <td>{label(actorKey(row))}</td>
              <td><time dateTime={row.lastUsedAt}>{shanghai.format(new Date(row.lastUsedAt))}</time></td>
              <td>
                {count.format(row.totalTokens)}
                {row.planQuestionTokens !== undefined && row.planQuestionTokens > 0 &&
                  <small>含「问一问」{count.format(row.planQuestionTokens)}</small>}
              </td>
            </tr>)}</tbody>
        </table>
        {limit < rows.length && <button className="btn" type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>加载更多</button>}
      </>}
      {report.unallocatedTaskCount > 0 && <p className="cred-note">
        另有 {report.unallocatedTaskCount} 个历史任务涉及多条凭证，用量无法分摊，未计入合计。
      </p>}
      <p className="cred-note">仅统计可见项目已入账的用量。任务未上报 token 时，可到「操作记录」查看使用人和任务。「问一问」按提问人统计，已计入总量。审批后执行的任务按审批人统计，其余按触发人统计。</p>
    </>
  );
}
