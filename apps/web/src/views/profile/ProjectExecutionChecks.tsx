import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTaskMessages } from "../../components/task-i18n.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";

const capabilities = ["review", "plan", "commits", "implementation"] as const;
const badges = { passed: "st-active", failed: "st-rejected", unauthorized: "st-candidate", unverified: "st-disabled" };
type Capability = typeof capabilities[number];
type Cell = { status: keyof typeof badges; taskId?: string; headSha?: string; createdAt?: string };
type ExecutionChecks = {
  projectId: number;
  perTrigger: number;
  checks: { capability: Capability; docker: Cell; substrate: Cell }[];
  unassigned: number;
};
type Result = ExecutionChecks | "denied" | "unavailable";

async function fetchExecutionChecks(projectId: number, signal: AbortSignal): Promise<Result> {
  const response = await fetch(`/api/projects/${projectId}/execution-checks`, { credentials: "same-origin", cache: "no-store", signal });
  if (!response.ok) return [401, 403, 404].includes(response.status) ? "denied" : "unavailable";
  const body: ExecutionChecks = await response.json();
  if (body.projectId !== projectId || !Array.isArray(body.checks)) return "unavailable";
  return body;
}

function Outcome({ projectId, label, cell }: { projectId: number; label: string; cell?: Cell }) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const copy = en ? { passed: "Passed", failed: "Failed", unauthorized: "Not authorized", unverified: "No evidence" }
    : { passed: "通过", failed: "失败", unauthorized: "未获授权", unverified: "缺少证据" };
  const status = cell && Object.hasOwn(badges, cell.status) ? cell.status : "unverified";
  const time = cell?.createdAt && Date.parse(cell.createdAt);
  const view = en ? "View task" : "查看任务";
  return <td>
    <span className={`pp-badge ${badges[status]}`}>{copy[status]}</span>{" "}
    {cell?.headSha && <code title={cell.headSha}>{cell.headSha.slice(0, 8)}</code>}{" "}
    {cell?.taskId && <Link className="text-button" aria-label={label + " · " + view}
      to={`/tasks?project=${projectId}&task=${encodeURIComponent(cell.taskId)}`}>{view}</Link>}
    {typeof time === "number" && Number.isFinite(time) &&
      <div className="pp-note"><time dateTime={cell?.createdAt}>{new Date(time).toLocaleString(locale)}</time></div>}
  </td>;
}

function Results({ projectId, open }: { projectId: number; open: boolean }) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const labels = en ? { review: "MR review", plan: "Planning", commits: "Commit cleanup", implementation: "Approved implementation" }
    : { review: "MR 评审", plan: "生成计划", commits: "整理提交", implementation: "审批实施" };
  const [result, setResult] = useState<Result>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) {
      setResult(undefined);
      return;
    }
    let active: AbortController | undefined;
    const read = () => {
      active?.abort();
      setResult(undefined);
      if (document.hidden) return;
      const controller = new AbortController();
      active = controller;
      void fetchExecutionChecks(projectId, controller.signal).catch(() => "unavailable" as const).then(next => {
        if (!controller.signal.aborted) setResult(next);
      });
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => {
      active?.abort();
      document.removeEventListener("visibilitychange", read);
    };
  }, [attempt, open, projectId]);
  if (!open) return null;
  if (!result) return <p role="status" className="pp-note">{en ? "Loading recent tasks…" : "正在读取近期任务…"}</p>;
  const reload = <button type="button" className="text-button" onClick={() => { setResult(undefined); setAttempt(n => n + 1); }}>
    {en ? "Reload" : "重新读取"}
  </button>;
  if (typeof result === "string") return <InlineNotice tone="warning" action={reload}>
    {result === "denied"
      ? (en ? "Project checks are unavailable to this account. Check your project access." : "无法访问项目验证记录。请核对当前账号和项目权限。")
      : (en ? "Could not load verification records." : "暂时无法读取验证记录。")}
  </InlineNotice>;
  return <div className="pp-page">
    <p className="pp-note">
      {en ? `The latest ${result.perTrigger} public tasks per trigger are checked. Only the newest result per backend is shown.`
        : `每种触发方式取最近 ${result.perTrigger} 个公开任务。各端仅显示最新一条。`}
      {result.unassigned > 0 && (en ? ` Records with no confirmed backend are excluded (${result.unassigned}).`
        : `另有 ${result.unassigned} 条记录无法确定执行端，未归入两列。`)}
    </p>
    <table className="pp-table" aria-label={en ? "Recent results by backend" : "各执行端近期验证结果"}>
      <thead><tr><th scope="col">{en ? "Capability" : "能力"}</th><th scope="col">Docker</th><th scope="col">Substrate</th></tr></thead>
      <tbody>{capabilities.map(capability => {
        const row = result.checks.find(item => item.capability === capability);
        return <tr key={capability}>
          <th scope="row">{labels[capability]}</th>
          <Outcome label={labels[capability] + " · Docker"} projectId={projectId} cell={row?.docker} />
          <Outcome label={labels[capability] + " · Substrate"} projectId={projectId} cell={row?.substrate} />
        </tr>;
      })}</tbody>
    </table>
    <p className="pp-note">{en
      ? "Reviews and plans require a successful report. Commit cleanup requires a push. Approved implementation also requires verification. Open a task for the commit and any retry actions available to you."
      : "评审和计划需回写成功，整理提交需已推送，审批实施还需验证通过。打开任务可查看提交详情和当前可用的重试操作。"}</p>
    <div className="pp-card-foot">{reload}</div>
  </div>;
}

export function ProjectExecutionChecks({ projectId }: { projectId: number }) {
  const { locale } = useTaskMessages();
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return <section className="pp-card" lang={locale}>
    <details data-testid="execution-checks" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="project-readiness-toggle"><Icon size={16} aria-hidden="true" />
        <strong>{locale === "en" ? "Backend verification" : "执行端验证"}</strong>
      </summary>
      <Results key={projectId} projectId={projectId} open={open} />
    </details>
  </section>;
}
