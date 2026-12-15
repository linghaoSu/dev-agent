import { lazy, Suspense } from "react";
import type { Task } from "../api.ts";

const WebTerminal = lazy(() => import("../WebTerminal.tsx").then((module) => ({ default: module.WebTerminal })));

export function TerminalPanel({ connectTarget, frameless = false, selectedTask, showTerminal, oauth = false, resizeOnConnect = false, onResizeConfirmed, onDisconnect }: { connectTarget?: HTMLElement | null; frameless?: boolean; selectedTask: Task | null; showTerminal: boolean; oauth?: boolean; resizeOnConnect?: boolean; onResizeConfirmed?: () => void; onDisconnect?: () => void }) {
  const content =
    showTerminal && selectedTask ? (
      <Suspense fallback={<div className="terminal-placeholder">终端加载中…</div>}>
        <WebTerminal connectTarget={connectTarget} taskId={selectedTask.id} oauth={oauth} backend={selectedTask.runnerExecution?.backend} resizeOnConnect={resizeOnConnect} onResizeConfirmed={onResizeConfirmed} onDisconnect={onDisconnect} />
      </Suspense>
    ) : (
      <div className="terminal-placeholder">选择任务并打开终端。</div>
    );

  if (frameless) {
    return <div className="terminal-body">{content}</div>;
  }

  return (
    <section className="terminal-panel">
      <div className="panel-head compact">
        <div>
          <h2>WebTTY</h2>
          <p>使用 `/session open` 接入，然后粘贴 MR 回复中的令牌。</p>
        </div>
      </div>
      {content}
    </section>
  );
}
