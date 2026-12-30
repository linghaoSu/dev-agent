export function ModelRetryHint({ retryAt }: { retryAt: string }) {
  // Display whole seconds without inviting a retry before a fractional delay has elapsed.
  const time = new Date(Math.ceil(Date.parse(retryAt) / 1000) * 1000);
  return <>模型限流 · 上游建议 <time dateTime={retryAt}>{time.toLocaleString("zh-CN", { timeZoneName: "short" })}</time> 后重试</>;
}
