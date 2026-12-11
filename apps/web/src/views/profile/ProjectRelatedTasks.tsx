import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";

import { fetchTaskGroupPage, type TaskGroupPage } from "../../api.ts";

type Result = { groups: TaskGroupPage["groups"]; incomplete: boolean };
const kinds = ["issue", "mr"] as const;

export function ProjectRelatedTasks({ projectId }: { projectId: number }) {
  const [result, setResult] = useState<Result>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void Promise.allSettled(kinds.map((kind) => fetchTaskGroupPage({ projectId, kind, limit: 5 }))).then((pages) => {
      if (!live) return;
      const groups = pages.flatMap((page) => page.status === "fulfilled" ? page.value.groups : []);
      groups.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.key.localeCompare(b.key));
      setResult({ groups: groups.slice(0, 5), incomplete: pages.some((page) => page.status === "rejected") });
    });
    return () => { live = false; };
  }, [attempt, projectId]);

  const queue = `/tasks?project=${projectId}`;
  return (
    <section className="pp-card project-overview-related">
      <div className="pp-card-head"><h2>相关 Issue / MR</h2></div>
      {result === undefined && <p className="pp-note" role="status">读取中…</p>}
      {result?.groups.length ? (
        <ul className="project-overview-objects">
          {result.groups.map((group) => (
            <li key={group.key}>
              <Link to={`${queue}&task=${encodeURIComponent(group.latestTask.id)}`}>
                <code>{group.kind === "issue" ? "#" : "!"}{group.iid}</code>
                <span><strong>{group.title || "标题未记录"}</strong><small>{group.taskCount} 次任务</small></span>
                <ChevronRight aria-hidden="true" size={14} />
              </Link>
            </li>
          ))}
        </ul>
      ) : result && !result.incomplete && <p className="pp-note">暂无相关任务。</p>}
      {result?.incomplete && <p className="pp-note">
        部分任务无法读取。 <button className="text-button" onClick={() => { setResult(undefined); setAttempt(attempt + 1); }}
          type="button">重试</button>
      </p>}
      <div className="pp-card-foot"><Link to={queue}>查看项目任务队列</Link></div>
    </section>
  );
}
