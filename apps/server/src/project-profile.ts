/**
 * Project profile (docs/design/project-profile-design.md): server-side pieces
 * that are not storage — body validation and the project scope. The store's
 * record types and the fingerprint are in the kernel's store-profile-records.ts. Selection and rendering are in
 * `@ci-agent/shared` so the console previews with the same code.
 */
import {
  isValidPathGlob,
  PROFILE_PROMOTION_POLICIES,
  PROFILE_RULE_CATEGORIES,
  PROFILE_RULE_LIMITS,
  PROFILE_RULE_STRENGTHS,
  PROFILE_RULE_TRIGGERS,
  PROFILE_SETTINGS_LIMITS,
  type ProfileRuleCategory,
  type ProfileRuleContent,
  type ProfileRuleStrength,
  type ProfileRuleTrigger,
  type ProfileScope,
} from "@ci-agent/shared";

import type { ProfileSettingsPatch } from "./store-profile-records.ts";

// The store's record types, the fingerprint and the content comparison moved to the kernel's store-profile-records.ts
// (consolidation-plan-2026-11 1.4); re-exported for the module's callers and tests.
export {
  profileContentChanged,
  profileRuleFingerprint,
  type FindingOutcomeInput,
  type ProfileActor,
  type ProfileBackfillCreateInput,
  type ProfileBackfillGuard,
  type ProfileBackfillPatch,
  type ProfileHarvestStatePatch,
  type ProfileRuleCreateInput,
  type ProfileRuleEvidenceInput,
  type ProfileRuleGuard,
  type ProfileRuleStatsEntry,
  type ProfileRuleUpdate,
  type ProfileRuleUpdateResult,
  type ProfileRuleUsage,
  type ProfileSettingsPatch,
} from "./store-profile-records.ts";

export const projectProfileScope = (projectId: number): ProfileScope => ({ scopeKind: "project", scopeRef: String(projectId) });

export class ProfileValidationError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(body: Record<string, unknown>, key: string, label: string, max: number, required: boolean): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new ProfileValidationError(`${label}不能为空`);
    return undefined;
  }
  if (typeof value !== "string") throw new ProfileValidationError(`${label}必须是字符串`);
  const trimmed = value.trim();
  if (required && trimmed === "") throw new ProfileValidationError(`${label}不能为空`);
  if ([...trimmed].length > max) throw new ProfileValidationError(`${label}不能超过 ${max} 字`);
  return trimmed === "" ? undefined : trimmed;
}

function stringList(body: Record<string, unknown>, key: string, label: string, maxItems: number, maxLength: number): string[] {
  const value = body[key] ?? [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ProfileValidationError(`${label}必须是字符串数组`);
  }
  const items = [...new Set((value as string[]).map((item) => item.trim()).filter(Boolean))];
  if (items.length > maxItems) throw new ProfileValidationError(`${label}最多 ${maxItems} 项`);
  for (const item of items) {
    if (item.length > maxLength) throw new ProfileValidationError(`${label}的每项不能超过 ${maxLength} 个字符`);
  }
  return items;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ProfileValidationError(`${label}必须是 ${allowed.join(" / ")} 之一`);
  }
  return value as T;
}

const CONTENT_KEYS = ["title", "body", "why", "category", "strength", "pathGlobs", "languages", "triggers", "examples", "pinned"];

/** A create or edit body; unknown keys other than `extraKeys` are refused so a typo never silently does nothing. */
export function parseProfileRuleContent(raw: unknown, extraKeys: readonly string[] = []): ProfileRuleContent {
  if (!isRecord(raw)) throw new ProfileValidationError("请求体必须是对象");
  for (const key of Object.keys(raw)) {
    if (!CONTENT_KEYS.includes(key) && !extraKeys.includes(key)) throw new ProfileValidationError(`不支持的字段：${key}`);
  }
  const limits = PROFILE_RULE_LIMITS;
  const pathGlobs = stringList(raw, "pathGlobs", "适用路径", limits.pathGlobs, limits.pathGlob);
  const invalid = pathGlobs.find((glob) => !isValidPathGlob(glob) || glob.endsWith("/"));
  if (invalid) throw new ProfileValidationError(`路径 glob 无效：${invalid}`);
  const languages = stringList(raw, "languages", "语言", limits.languages, limits.language)
    .map((language) => language.replace(/^\./, "").toLowerCase());
  const triggerValues = raw.triggers ?? ["review", "fix"];
  if (!Array.isArray(triggerValues)) throw new ProfileValidationError("注入到必须是数组");
  const triggers = [...new Set(triggerValues.map((value) => oneOf<ProfileRuleTrigger>(value, PROFILE_RULE_TRIGGERS, "注入到")))];
  if (triggers.length === 0) throw new ProfileValidationError("至少选择一种注入的任务类型");
  const examplesRaw = raw.examples ?? {};
  if (!isRecord(examplesRaw)) throw new ProfileValidationError("示例必须是对象");
  for (const key of Object.keys(examplesRaw)) {
    if (key !== "bad" && key !== "good") throw new ProfileValidationError(`不支持的示例字段：${key}`);
  }
  const bad = text(examplesRaw, "bad", "反例", limits.example, false);
  const good = text(examplesRaw, "good", "正例", limits.example, false);
  if (raw.pinned !== undefined && typeof raw.pinned !== "boolean") throw new ProfileValidationError("置顶必须是布尔值");
  const why = text(raw, "why", "原因", limits.why, false);
  return {
    title: text(raw, "title", "标题", limits.title, true)!,
    body: text(raw, "body", "规则内容", limits.body, true)!,
    ...(why ? { why } : {}),
    category: oneOf<ProfileRuleCategory>(raw.category, PROFILE_RULE_CATEGORIES, "类别"),
    strength: oneOf<ProfileRuleStrength>(raw.strength ?? "should", PROFILE_RULE_STRENGTHS, "强度"),
    pathGlobs,
    languages,
    triggers: PROFILE_RULE_TRIGGERS.filter((trigger) => triggers.includes(trigger)),
    examples: { ...(bad ? { bad } : {}), ...(good ? { good } : {}) },
    pinned: raw.pinned === true,
  };
}

const SETTING_LABEL = {
  injectTokenBudget: "注入预算",
  injectMaxRules: "条数上限",
  promotionThreshold: "自动通过的信号阈值",
  promotionDelayDays: "审批期",
  negativeDisableThreshold: "自动停用的否决次数",
} as const;

const EMBEDDING_MODEL_MAX_LENGTH = 128;

export function parseProfileSettingsPatch(raw: unknown): ProfileSettingsPatch {
  if (!isRecord(raw)) throw new ProfileValidationError("请求体必须是对象");
  const patch: ProfileSettingsPatch = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "injectTokenBudget" || key === "injectMaxRules" || key === "promotionThreshold" || key === "promotionDelayDays") {
      const { min, max } = PROFILE_SETTINGS_LIMITS[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new ProfileValidationError(`${SETTING_LABEL[key]}必须是 ${min}–${max} 之间的整数`);
      }
      patch[key] = value;
    } else if (key === "negativeDisableThreshold") {
      const { min, max } = PROFILE_SETTINGS_LIMITS[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new ProfileValidationError(`${SETTING_LABEL[key]}必须是 ${min}–${max} 之间的整数`);
      }
      patch[key] = value;
    } else if (key === "negativeDisableRate") {
      const { min, max } = PROFILE_SETTINGS_LIMITS[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
        throw new ProfileValidationError(`自动停用的否决率必须是 ${min}–${max} 之间的数`);
      }
      patch[key] = value;
    } else if (key === "outputFilterThreshold") {
      const { min, max } = PROFILE_SETTINGS_LIMITS[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
        throw new ProfileValidationError(`相似度阈值必须是 ${min}–${max} 之间的数`);
      }
      patch.outputFilterThreshold = Math.round(value * 1000) / 1000;
    } else if (key === "outputFilterEnabled") {
      if (typeof value !== "boolean") throw new ProfileValidationError("outputFilterEnabled 必须是布尔值");
      patch.outputFilterEnabled = value;
    } else if (key === "embeddingCredentialId" || key === "embeddingModel") {
      if (value === null || value === "") {
        patch[key] = null;
        continue;
      }
      const limit = key === "embeddingModel" ? EMBEDDING_MODEL_MAX_LENGTH : 64;
      if (typeof value !== "string" || !value.trim() || value.trim().length > limit || /[\s"'\\]/.test(value.trim())) {
        throw new ProfileValidationError(key === "embeddingModel" ? `embedding 模型必须是不超过 ${limit} 个字符、不含空白的字符串` : "embedding 凭证无效");
      }
      patch[key] = value.trim();
    } else if (key === "negativeAutoDisable") {
      if (typeof value !== "boolean") throw new ProfileValidationError("negativeAutoDisable 必须是布尔值");
      patch.negativeAutoDisable = value;
    } else if (key === "promotionPolicy") {
      patch.promotionPolicy = oneOf(value, PROFILE_PROMOTION_POLICIES, "候选生效策略");
    } else if (key === "citeFooter") {
      if (typeof value !== "boolean") throw new ProfileValidationError("citeFooter 必须是布尔值");
      patch.citeFooter = value;
    } else {
      throw new ProfileValidationError(`不支持的字段：${key}`);
    }
  }
  return patch;
}
