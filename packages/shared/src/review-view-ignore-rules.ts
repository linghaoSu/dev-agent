/**
 * review-view-design §18.2: one layer's ignore-rule table — its §18.2.1 checks as a PUT sends it, and the
 * lenient read-back of a stored table. Moved here from apps/server/src/modules/review-view/ignore-rules.ts
 * (consolidation-plan-2026-11 1.4) so the server's store reads tables back without importing the module;
 * merging the layers stays in the module.
 */
import { isValidPathGlob } from "./path-glob.ts";
import {
  REVIEW_VIEW_FILE_TYPES,
  REVIEW_VIEW_IGNORE_RULE_ACTIONS,
  REVIEW_VIEW_IGNORE_RULE_LIMITS,
  type ReviewViewFileType,
  type ReviewViewIgnoreRule,
  type ReviewViewIgnoreRuleMatch,
} from "./review-view.ts";

/** A rule's identity: what a lower layer overrides and what a file records. */
export function ignoreRuleId(match: ReviewViewIgnoreRuleMatch): string {
  return match.kind === "glob" ? `glob:${match.pattern}` : `type:${match.type}`;
}

export class IgnoreRuleValidationError extends Error {}

/**
 * §18.2.1 checks for one layer's table as a PUT sends it. Anything wrong is an
 * error, never a silent fix: the table is what the user will see next time.
 */
export function parseIgnoreRules(raw: unknown, options: { allowOff: boolean }): ReviewViewIgnoreRule[] {
  if (!Array.isArray(raw)) {
    throw new IgnoreRuleValidationError("rules 必须是数组");
  }
  if (raw.length > REVIEW_VIEW_IGNORE_RULE_LIMITS.rulesPerLayer) {
    throw new IgnoreRuleValidationError(`每层至多 ${REVIEW_VIEW_IGNORE_RULE_LIMITS.rulesPerLayer} 条规则`);
  }
  const seen = new Set<string>();
  return raw.map((item, index) => {
    const rule = parseIgnoreRule(item, index, options);
    const id = ignoreRuleId(rule.match);
    if (seen.has(id)) {
      throw new IgnoreRuleValidationError(`第 ${index + 1} 条规则与本层前面的规则重复：${describeIgnoreRule(rule.match)}`);
    }
    seen.add(id);
    return rule;
  });
}

function parseIgnoreRule(item: unknown, index: number, options: { allowOff: boolean }): ReviewViewIgnoreRule {
  const at = `第 ${index + 1} 条规则`;
  if (!isRecord(item)) throw new IgnoreRuleValidationError(`${at}必须是对象`);
  for (const key of Object.keys(item)) {
    if (key !== "match" && key !== "action" && key !== "note") throw new IgnoreRuleValidationError(`${at}有不支持的字段：${key}`);
  }
  const match = parseMatch(item.match, at);
  const actions = options.allowOff ? REVIEW_VIEW_IGNORE_RULE_ACTIONS : REVIEW_VIEW_IGNORE_RULE_ACTIONS.filter((action) => action !== "off");
  if (typeof item.action !== "string" || !(actions as readonly string[]).includes(item.action)) {
    throw new IgnoreRuleValidationError(`${at}的 action 必须是 ${actions.join(" / ")} 之一`);
  }
  let note: string | undefined;
  if (item.note !== undefined && item.note !== null) {
    if (typeof item.note !== "string") throw new IgnoreRuleValidationError(`${at}的说明必须是字符串`);
    note = item.note.trim();
    if ([...note].length > REVIEW_VIEW_IGNORE_RULE_LIMITS.note) {
      throw new IgnoreRuleValidationError(`${at}的说明不能超过 ${REVIEW_VIEW_IGNORE_RULE_LIMITS.note} 个字`);
    }
  }
  return { match, action: item.action as ReviewViewIgnoreRule["action"], ...(note ? { note } : {}) };
}

function parseMatch(raw: unknown, at: string): ReviewViewIgnoreRuleMatch {
  if (!isRecord(raw)) throw new IgnoreRuleValidationError(`${at}缺少 match`);
  if (raw.kind === "glob") {
    for (const key of Object.keys(raw)) {
      if (key !== "kind" && key !== "pattern") throw new IgnoreRuleValidationError(`${at}的 match 有不支持的字段：${key}`);
    }
    const pattern = typeof raw.pattern === "string" ? raw.pattern.trim() : "";
    if (pattern === "") throw new IgnoreRuleValidationError(`${at}的路径模式不能为空`);
    if (pattern.length > REVIEW_VIEW_IGNORE_RULE_LIMITS.pattern) {
      throw new IgnoreRuleValidationError(`${at}的路径模式不能超过 ${REVIEW_VIEW_IGNORE_RULE_LIMITS.pattern} 个字符`);
    }
    if (pattern.endsWith("/")) {
      throw new IgnoreRuleValidationError(`${at}的路径模式以 / 结尾，只匹配目录，命不中任何文件；目录下的文件请写成 ${pattern}**`);
    }
    if (!isValidPathGlob(pattern)) {
      throw new IgnoreRuleValidationError(`${at}的路径模式无法解析：${pattern}（检查 [ ] 里的字符范围）`);
    }
    return { kind: "glob", pattern };
  }
  if (raw.kind === "type") {
    for (const key of Object.keys(raw)) {
      if (key !== "kind" && key !== "type") throw new IgnoreRuleValidationError(`${at}的 match 有不支持的字段：${key}`);
    }
    if (typeof raw.type !== "string" || !(REVIEW_VIEW_FILE_TYPES as readonly string[]).includes(raw.type)) {
      throw new IgnoreRuleValidationError(`${at}的改动类型必须是 ${REVIEW_VIEW_FILE_TYPES.join(" / ")} 之一`);
    }
    return { kind: "type", type: raw.type as ReviewViewFileType };
  }
  throw new IgnoreRuleValidationError(`${at}的 match.kind 必须是 glob 或 type`);
}

/**
 * A stored table read back. Rows only ever hold what `parseIgnoreRules`
 * accepted, but a bad row must not break view generation: whatever does not
 * parse is dropped and reported, the rest kept. Null (never saved) reads as [].
 */
export function storedIgnoreRules(raw: unknown, options: { allowOff: boolean }, onDrop?: (message: string) => void): ReviewViewIgnoreRule[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    onDrop?.("ignore rules are not an array");
    return [];
  }
  const seen = new Set<string>();
  const rules: ReviewViewIgnoreRule[] = [];
  raw.forEach((item, index) => {
    try {
      const rule = parseIgnoreRule(item, index, options);
      const id = ignoreRuleId(rule.match);
      if (seen.has(id)) throw new IgnoreRuleValidationError(`duplicate ${id}`);
      seen.add(id);
      rules.push(rule);
    } catch (error) {
      onDrop?.(`ignore rule ${index + 1} dropped: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return rules;
}

/** The rule as people read it: the pattern, or the file type in words. */
export function describeIgnoreRule(match: ReviewViewIgnoreRuleMatch): string {
  return match.kind === "glob" ? match.pattern : FILE_TYPE_TEXT[match.type];
}

const FILE_TYPE_TEXT: Record<ReviewViewFileType, string> = {
  added: "新增文件",
  deleted: "删除文件",
  renamed: "重命名文件",
  binary: "二进制文件",
  lockfile: "锁文件",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
