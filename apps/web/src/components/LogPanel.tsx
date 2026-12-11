import { RawLogStream } from "./RawLogStream.tsx";
import { TokenUsagePanel } from "./TokenUsagePanel.tsx";
import { TranscriptStream } from "./transcript.tsx";
import { downloadTaskDiagnostics, reportIssueUrl } from "../task-diagnostics.ts";
import { parseAgentTurns, type Task } from "@ci-agent/shared";
import { useMemo, useState } from "react";
import type { AgentLog, TaskDetail } from "../api.ts";

export type LogView = "transcript" | "raw";

export function LogPanel({
  autoFollow = false,
  autoFollowKey = "none",
  embedded = false,
  isReviewTask = false,
  logs,
  subagentThreads,
  task,
  tokenUsage,
  tokenUsageBaseline,
}: {
  autoFollow?: boolean;
  autoFollowKey?: string;
  embedded?: boolean;
  /** Only a review task's final answer is a review payload. */
  isReviewTask?: boolean;
  logs: AgentLog[];
  subagentThreads?: TaskDetail["subagentThreads"];
  task?: Task;
  tokenUsage?: TaskDetail["tokenUsage"];
  tokenUsageBaseline?: TaskDetail["tokenUsageBaseline"];
}) {
  const [activeLogView, setActiveLogView] = useState<LogView>("transcript");
  // The baseline is what keeps a resumed session's turn headers agreeing with
  // the task total above them; without it each turn reports the whole
  // session's running total instead of this task's share.
  const turns = useMemo(
    () => parseAgentTurns(logs, { terminalOutput: true, liveOutput: true, ...(tokenUsageBaseline ? { baseline: tokenUsageBaseline } : {}) }),
    [logs, tokenUsageBaseline],
  );
  const followResetKey = `${autoFollowKey}-${autoFollow ? "follow" : "manual"}`;

  return (
    <section className={embedded ? "log-panel embedded" : "log-panel"}>
      <div className="log-toolbar">
        {embedded ? (
          <span className="log-toolbar-label">任务运行过程</span>
        ) : (
          <div>
            <h2>任务运行过程</h2>
            <p>助手消息、工具调用、stderr 与系统事件。</p>
          </div>
        )}
        <div className="segmented" aria-label="运行过程视图">
          <button
            aria-pressed={activeLogView === "transcript"}
            className={activeLogView === "transcript" ? "selected" : ""}
            onClick={() => setActiveLogView("transcript")}
            type="button"
          >
            运行过程
          </button>
          <button
            aria-pressed={activeLogView === "raw"}
            className={activeLogView === "raw" ? "selected" : ""}
            onClick={() => setActiveLogView("raw")}
            type="button"
          >
            原始日志
          </button>
        </div>
        {task ? (
          <div className="log-diagnostic-actions">
            <button
              className="text-button"
              onClick={() => downloadTaskDiagnostics(task, logs)}
              title="下载任务状态及已识别的诊断事件，省略原始日志内容"
              type="button"
            >
              导出脱敏日志
            </button>
            {task.status === "FAILED" || task.status === "BLOCKED_AUTH" || task.status === "BLOCKED_CREDENTIAL_SCOPE" ? (
              <a className="text-button" href={reportIssueUrl} rel="noreferrer" target="_blank">提交 GitHub Issue</a>
            ) : null}
          </div>
        ) : null}
      </div>
      {activeLogView === "transcript" ? <TokenUsagePanel compact tokenUsage={tokenUsage} /> : null}
      {activeLogView === "transcript" ? (
        <TranscriptStream
          autoFollow={autoFollow}
          isReviewTask={isReviewTask}
          key={`transcript-${followResetKey}`}
          subagentThreads={subagentThreads}
          turns={turns}
        />
      ) : (
        <RawLogStream autoFollow={autoFollow} key={`raw-${followResetKey}`} logs={logs} />
      )}
    </section>
  );
}
