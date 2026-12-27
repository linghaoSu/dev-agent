import { useState } from "react";
import { formatTime, formatTokenCount } from "./shared.ts";
import type { TaskDetail } from "../api.ts";
import { UsageTaskDetails } from "../views/TokenUsageDetails.tsx";

function TaskReceipts({ taskId, taskRef }: { taskId: string; taskRef: string }) {
  const [open, setOpen] = useState(false);
  return <details className="token-usage-details token-task-details" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>模型请求回执</summary>
    {open && <UsageTaskDetails taskId={taskId} taskRef={taskRef} />}
  </details>;
}

export function TokenUsagePanel({
  compact = false,
  tokenUsage,
  taskId,
  usageTaskRef,
}: {
  compact?: boolean;
  tokenUsage?: TaskDetail["tokenUsage"];
  taskId?: string;
  usageTaskRef?: TaskDetail["usageTaskRef"];
}) {
  const receipts = taskId && usageTaskRef && /^[a-f0-9]{64}$/.test(usageTaskRef)
    ? <TaskReceipts key={usageTaskRef} taskId={taskId} taskRef={usageTaskRef} /> : null;
  if (!tokenUsage?.samples.length) {
    // A rejected request can have a gateway receipt without a usage sample.
    return receipts && <div className="token-usage">{receipts}</div>;
  }
  return (
    <div className={compact ? "token-usage compact" : "token-usage"}>
      <div className="token-usage-head">
        <span>Token 用量</span>
        <strong>{formatTokenCount(tokenUsage.total.totalTokens)}</strong>
      </div>
      <div className="token-usage-grid" aria-label="Token 用量合计">
        <TokenUsageMetric label="输入" value={tokenUsage.total.inputTokens} />
        <TokenUsageMetric label="输出" value={tokenUsage.total.outputTokens} />
        <TokenUsageMetric label="缓存" value={tokenUsage.total.cachedInputTokens} />
        <TokenUsageMetric label="合计" value={tokenUsage.total.totalTokens} />
      </div>
      <details className="token-usage-details">
        <summary>
          <span>用量明细</span>
          <span>{tokenUsage.samples.length} 条</span>
        </summary>
        <div className="token-usage-samples">
          {tokenUsage.samples.map((sample, index) => (
            <div className="token-usage-sample" key={`${sample.timestamp}-${sample.label}-${index}`}>
              <time>{formatTime(sample.timestamp)}</time>
              <span title={sample.label}>{sample.label}</span>
              <strong>{formatTokenCount(sample.totalTokens)}</strong>
            </div>
          ))}
        </div>
      </details>
      {receipts}
    </div>
  );
}

export function TokenUsageMetric({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{formatTokenCount(value)}</strong>
    </div>
  );
}
