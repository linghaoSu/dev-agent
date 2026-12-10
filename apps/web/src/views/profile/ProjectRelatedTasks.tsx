import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { fetchTaskGroupPage, type TaskGroupPage } from "../../api.ts";
import { operationalStatusLabel } from "../../task-status.ts";

const objectGroups = {
  issue: { title: "最近的 Issue", label: "#", empty: "这个项目还没有 Issue 任务。" },
  mr: { title: "最近的合并请求", label: "!", empty: "这个项目还没有合并请求任务。" },
};

const reviewTriggers = new Set(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"]);

function RecentObjectPanel({ projectId, kind, onSuccessfulReview }: {
  projectId: number; kind: keyof typeof objectGroups; onSuccessfulReview?: (confirmed: boolean) => void;
}) {
  const [groups, setGroups] = useState<TaskGroupPage["groups"]>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const copy = objectGroups[kind];
  const queueUrl = `/tasks?project=${projectId}`;

  useEffect(() => {
    let live = true;
    fetchTaskGroupPage({ projectId, kind, limit: 5 }).then(
      (page) => {
        if (!live) return;
        setGroups(page.groups);
        onSuccessfulReview?.(page.groups.some(({ latestTask }) => latestTask.status === "COMPLETED"
          && latestTask.reportStatus === "REPORTED" && reviewTriggers.has(latestTask.trigger)));
      },
      () => { if (live) setError(true); },
    );
    return () => { live = false; };
  }, [attempt, kind, onSuccessfulReview, projectId]);

  return (
    <section className="pp-card">
      <div className="pp-card-head"><h2>{copy.title}</h2></div>
      {error ? (
        <p className="pp-note">
          读取失败。{" "}
          <button className="text-button" type="button" onClick={() => { setError(false); setAttempt(attempt + 1); }}>
            重试
          </button>
        </p>
      ) : groups === undefined ? <p className="pp-note" role="status">读取中…</p>
        : groups.length === 0 ? <p className="pp-note">{copy.empty}</p> : (
          <div className="pp-mini">
            {groups.map((group) => {
              const number = `${copy.label}${group.iid}`;
              return (
                <Link key={group.key} to={`${queueUrl}&task=${encodeURIComponent(group.latestTask.id)}`}>
                  <span className="pp-mini-title"><code>{number}</code> {group.title ?? ""}</span>
                  <span className="pp-when">{operationalStatusLabel(group.latestTask)}</span>
                </Link>
              );
            })}
          </div>
        )}
    </section>
  );
}

export function ProjectRelatedTasks({ projectId, onSuccessfulReview }: {
  projectId: number; onSuccessfulReview?: (confirmed: boolean) => void;
}) {
  return (
    <div className="pp-cards">
      <RecentObjectPanel projectId={projectId} kind="issue" />
      <RecentObjectPanel projectId={projectId} kind="mr" {...(onSuccessfulReview ? { onSuccessfulReview } : {})} />
    </div>
  );
}
