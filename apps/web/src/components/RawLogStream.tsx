import { useAutoFollowScroll } from "../hooks.ts";
import { formatTime } from "./shared.ts";
import { PlayCircle } from "lucide-react";
import type { AgentLog } from "../api.ts";
import { groupTerminalLogs, stripAnsi } from "@ci-agent/shared";
import { useMemo } from "react";
import { TerminalLogOutput } from "./TerminalLogOutput.tsx";

export function RawLogStream({ autoFollow = false, logs }: { autoFollow?: boolean; logs: AgentLog[] }) {
  const tail = logs.at(-1);
  const scroll = useAutoFollowScroll(autoFollow, tail?.id ?? "empty");
  const groups = useMemo(() => groupTerminalLogs(logs), [logs]);

  return (
    <div
      className="log-stream"
      data-following={autoFollow ? String(scroll.following) : undefined}
      onScroll={scroll.onScroll}
      ref={scroll.ref}
    >
      {groups.map(({ log, terminalChunks }) => (
        <div className={`log-line ${log.stream}`} key={log.id}>
          <time>{formatTime(log.timestamp)}</time>
          <span>{log.stream}</span>
          {terminalChunks ? (
            <div className="terminal-log-group">
              <TerminalLogOutput chunks={terminalChunks} />
              {/* The screen keeps only its final state and bounded scrollback;
                  the raw view stays the complete fallback. */}
              <details className="terminal-log-raw">
                <summary>查看原始行（去除控制序列，共 {terminalChunks.length} 行）</summary>
                <pre><code>{stripAnsi(terminalChunks.join(""))}</code></pre>
              </details>
            </div>
          ) : (
            <pre><code>{stripAnsi(log.message)}</code></pre>
          )}
        </div>
      ))}
      {logs.length === 0 ? (
        <div className="empty-state">
          <PlayCircle size={18} />
          等待 Runner 输出。
        </div>
      ) : null}
    </div>
  );
}
