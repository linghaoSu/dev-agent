import { formatTime, formatTokenCount } from "./shared.ts";
import type { TaskDetail } from "../api.ts";

export function TokenUsagePanel({
  compact = false,
  tokenUsage,
}: {
  compact?: boolean;
  tokenUsage?: TaskDetail["tokenUsage"];
}) {
  if (!tokenUsage?.samples.length) {
    return null;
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
