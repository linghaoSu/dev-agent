import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { fetchTaskGroupPage, type TaskGroupPage } from "../../api.ts";
import { operationalStatusLabel } from "../../task-status.ts";

const reviewTriggers = new Set(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"]);
const types = ["issue", "mr"] as const;

export function ProjectRelatedTasks({ projectId, onSuccessfulReview }: {
  projectId: number; onSuccessfulReview?: (confirmed: boolean) => void;
}) {
  const [result, setResult] = useState<{ groups: TaskGroupPage["groups"]; failed: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const queueUrl = `/tasks?project=${projectId}`;
  useEffect(() => {
    let live = true;
    void Promise.allSettled(types.map((kind) => fetchTaskGroupPage({ projectId, kind, limit: 5 }))).then((pages) => {
      if (!live) return;
      const groups = pages.flatMap((page) => page.status === "fulfilled" ? page.value.groups : []);
      groups.sort((left, right) => (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? ""));
      setResult({ groups, failed: pages.some((page) => page.status === "rejected") });
      onSuccessfulReview?.(groups.some(({ kind, latestTask }) => kind === "mr" && latestTask.status === "COMPLETED"
        && latestTask.reportStatus === "REPORTED" && reviewTriggers.has(latestTask.trigger)));
    });
    return () => { live = false; };
  }, [attempt, onSuccessfulReview, projectId]);

  return (
    <section className="pp-card project-related-objects">
      <div className="pp-card-head"><h2>相关 Issue / MR</h2></div>
      {!result && <p className="pp-note" role="status">读取中…</p>}
      {result?.failed && <p className="pp-note" role="status">部分任务读取失败。{" "}
        <button className="text-button" type="button" onClick={() => { setResult(undefined); setAttempt(attempt + 1); }}>重试</button>
      </p>}
      {result && !result.failed && result.groups.length === 0 && <p className="pp-note">这个项目还没有 Issue 或合并请求任务。</p>}
      <ul className="project-object-list">
        {result?.groups.map((group) => (
          <li key={group.key}>
            <Link to={`${queueUrl}&task=${encodeURIComponent(group.latestTask.id)}`}>
              <code>{group.kind === "mr" ? "!" : "#"}{group.iid}</code>
              <span><strong>{group.title}</strong><small>{group.taskCount} 次任务</small></span>
              <span className="pp-note">{operationalStatusLabel(group.latestTask)}</span>
            </Link>
          </li>
        ))}
      </ul>
      <Link to={queueUrl}>查看项目任务</Link>
    </section>
  );
}
