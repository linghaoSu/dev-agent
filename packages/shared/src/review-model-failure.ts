// Only the category crosses the Actor boundary. Provider messages may include account or request data.
export const reviewModelFailureMessages = {
  "model-access": "当前凭证无权使用项目配置的模型。请在项目设置中选择有权使用的模型，再重新生成审查视图。",
  "model-unavailable": "项目配置的模型不可用。请在项目设置中选择可用的模型，再重新生成审查视图。",
};

export function reviewModelFailure(message: unknown): keyof typeof reviewModelFailureMessages | undefined {
  if (typeof message !== "string") return;
  if (/\bdo not have access to (?:the |this )?model\b/i.test(message)) return "model-access";
  if (/\bmodel_not_found\b|\bmodel\b[^\n]{0,160}\b(?:not found|does not exist|unsupported|not available|unavailable)\b/i.test(message)) {
    return "model-unavailable";
  }
}

// The adapter reports only the failed step, never the CLI's error text.
export const agyPlanFailureMessages = {
  "agy-credential": "AGY 未能取得任务凭证。",
  "agy-grant-denied": "AGY 任务凭证分发请求被拒绝。",
  "agy-oauth-profile": "AGY 无法读取分发的 OAuth 配置。",
  "agy-oauth-rejected": "AGY 收到 OAuth 授权被拒绝的响应。",
  "agy-cli-start": "AGY CLI 未能启动。",
  "agy-cli-exit": "AGY CLI 非零退出，具体原因未知。",
  "agy-cli-signal": "AGY CLI 被信号终止。",
  "agy-output-limit": "AGY CLI 的输出超过读取上限。",
  "agy-no-plan": "AGY CLI 已退出，但没有可用的计划结果。",
  "agy-network": "AGY 请求遇到网络连接错误。",
  "agy-upstream": "AGY 上游服务报告资源耗尽或服务不可用。",
  "agy-unknown": "AGY 规划失败，具体原因未知。",
};
export type AgyPlanFailure = keyof typeof agyPlanFailureMessages;
export const agyPlanFailureCodes = Object.keys(agyPlanFailureMessages) as AgyPlanFailure[];

export function isAgyPlanFailure(code: unknown): code is AgyPlanFailure {
  return typeof code === "string" && Object.hasOwn(agyPlanFailureMessages, code);
}
