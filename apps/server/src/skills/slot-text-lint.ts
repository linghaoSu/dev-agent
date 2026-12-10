/**
 * Contract-conflict hints for a slot's text (slot-prompt-preview-plan §4.2).
 *
 * A slot text or a skill's supplementary text can only change how a task is
 * done; the output format, result prefixes, push rules, GitLab writes, the
 * workspace and the answer language belong to the CI Agent's contract, and
 * the prompt's contract-precedence close already makes the contract win.
 * These hints only tell the writer which sentences will have no effect. They
 * never block a save (Q7: warn only): "check how JSON parse errors are
 * handled" is a fine review point that a keyword list cannot tell apart from
 * "answer in JSON".
 *
 * This is the one place the rules live: the binding PUT and the preview both
 * return its result, and the console only displays what they return.
 */

export type SlotTextLintRule = "output-format" | "result-prefix" | "push-permission" | "gitlab-write" | "workspace" | "language";

export interface SlotTextLint {
  role: string;
  /** `text`: the slot's own methodology; `supplement`: the text added to its skill. */
  field: "text" | "supplement";
  rule: SlotTextLintRule;
  /** The matched fragment, as written. */
  match: string;
  message: string;
}

interface Rule {
  rule: SlotTextLintRule;
  /** Case-insensitive; ASCII words match on word boundaries, so `resolve` does not hit `resolver`. */
  keywords: readonly string[];
  message: string;
}

const RULES: readonly Rule[] = [
  {
    rule: "output-format",
    keywords: ["输出 JSON", "输出JSON", "返回格式", "输出格式", "output format", "respond in JSON", "changeSummary"],
    message: "评审输出格式由 CI Agent 的评审 JSON 契约决定，这句不会生效",
  },
  {
    rule: "result-prefix",
    keywords: ["已修复:", "已修复：", "拒绝修复:", "拒绝修复：", "无法安全修复:", "无法安全修复：", "{\"result\""],
    message: "结果前缀由 CI Agent 判定，不要在方法里重新定义",
  },
  {
    rule: "push-permission",
    keywords: ["不要提交", "不要推送", "git push", "force push", "--no-push", "dry-run", "强推"],
    message: "是否提交 / 推送由任务类型决定，文本只能收窄、不能放宽；修复任务不推送会被判为失败",
  },
  {
    rule: "gitlab-write",
    keywords: ["发评论", "回复讨论", "resolve", "approve", "post comment", "打标签"],
    message: "评论与回帖由 CI Agent 发布，agent 不直接写 GitLab",
  },
  {
    rule: "workspace",
    keywords: ["worktree", "git clone", "切换分支", "checkout -b"],
    message: "工作区由 CI Agent 准备，不要另建 worktree、重新克隆或切换分支",
  },
  {
    rule: "language",
    keywords: ["用英文回答", "用中文回答", "answer in English", "answer in Chinese"],
    message: "最终回答语言由系统设置决定",
  },
];

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MATCHERS = RULES.map((rule) => ({
  ...rule,
  pattern: new RegExp(
    rule.keywords
      .map((keyword) => (/^[A-Za-z]/.test(keyword) ? `\\b${escape(keyword)}\\b` : escape(keyword)))
      .join("|"),
    "i",
  ),
}));

/** The contract conflicts one text states, at most one hint per rule. */
export function lintSlotText(text: string, role: string, field: SlotTextLint["field"] = "text"): SlotTextLint[] {
  const hints: SlotTextLint[] = [];
  for (const matcher of MATCHERS) {
    const found = matcher.pattern.exec(text);
    if (found) hints.push({ role, field, rule: matcher.rule, match: found[0], message: matcher.message });
  }
  return hints;
}

/** Hints for every text in a binding's slots: a text methodology, or a skill's supplement. */
export function lintBindingRoles(roles: Record<string, unknown> | undefined): SlotTextLint[] {
  const hints: SlotTextLint[] = [];
  for (const [role, value] of Object.entries(roles ?? {})) {
    if (!value || typeof value !== "object") continue;
    const text = (value as { text?: unknown }).text;
    if (typeof text !== "string") continue;
    hints.push(...lintSlotText(text, role, "skill" in value ? "supplement" : "text"));
  }
  return hints;
}
