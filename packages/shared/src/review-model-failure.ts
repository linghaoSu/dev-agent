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
