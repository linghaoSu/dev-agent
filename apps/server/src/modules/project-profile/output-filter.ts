/**
 * The output-side negative-suppression filter (docs/design/project-profile-design.md
 * §2.2.8, §2.2.10).
 *
 * Before the reporter publishes a review, every finding (title + body + the
 * code it is anchored on) is embedded and compared with this project's
 * samples — findings that were rejected (`FindingOutcome.outcome = rejected`)
 * and the text of active `avoid` rules. A finding whose nearest sample is at
 * least `outputFilterThreshold` similar AND whose path falls in that sample's
 * path scope is not published; it is kept on the review task's payload
 * (`filteredFindings`) for the task detail and the review view.
 *
 * Never filtered: findings citing a `must` rule, and the `security` category.
 * Never blocking: any failure (credential, timeout, database) publishes
 * everything, logs a warning on the task and records the reason on the
 * payload, where the profile page reads the latest one.
 *
 * Samples are maintained by the harvest task's phase 3 (`syncProfileEmbeddingSamples`).
 */
import {
  matchesPathGlob,
  profileRuleId,
  type FindingOutcomeRecord,
  type ProfileEmbeddingReadiness,
  type ProfileFilteredFinding,
  type ProfileFilteredSample,
  type ProfileOutputFilterResult,
  type ProfileRule,
  type ProfileSettings,
  type Task,
} from "@ci-agent/shared";

import { modelCredentialsOf } from "../../module-port-access.ts";
import { outputFilterResultOf, withOutputFilterResult } from "../../review-task-payload.ts";
import {
  effectiveEmbeddingModel,
  recordEmbeddingUsage,
  resolveEmbeddingCredential,
  type EmbeddingClientDeps,
  type EmbeddingCredential,
} from "./embedding-client.ts";
import {
  clipEmbeddingText,
  InMemoryProfileEmbeddingStore,
  PROFILE_EMBEDDING_KNN,
  type ProfileEmbeddingMatch,
  type ProfileEmbeddingReadinessState,
  type ProfileEmbeddingSample,
  type ProfileEmbeddingStore,
} from "../../store-profile-embeddings.ts";
import { citedSeqs, taskProfilePayload } from "./inject.ts";
import { projectProfileScope } from "../../project-profile.ts";
import type { ReviewComment } from "../../reporter.ts";
import { canonicalSeverity, normalizeReviewTaxonomy } from "../../review-taxonomy.ts";
import { triggerTraits } from "../../trigger-traits.ts";
import type { ProjectProfileStore, ReviewViewStore, TaskLogStore } from "../../store.ts";
import { anchoredSnippet } from "../../diff-snippet.ts";
import type { DiffSnippetLookup } from "../../ports/review-lifecycle.ts";

/** The whole filter step, embedding and search included; past it everything is published. */
export const PROFILE_FILTER_TIMEOUT_MS = 20_000;
/** Samples (re)computed per harvest run; the rest wait for the next run. */
export const PROFILE_SAMPLE_SYNC_LIMIT = 200;
/** Rejected findings looked back at when building samples. */
const SAMPLE_WINDOW_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------

/** What a finding is embedded as: title, body and (when known) the code it is anchored on. */
export function findingEmbeddingText(comment: Pick<ReviewComment, "title" | "body">, snippet?: string): string {
  return clipEmbeddingText([comment.title?.trim(), comment.body.trim(), snippet?.trim() ? `\n${snippet.trim()}` : undefined].filter(Boolean).join("\n"));
}

/** What a rejected finding is embedded as: its stored excerpt (title + body, ≤ 500 chars). */
export function outcomeEmbeddingText(outcome: Pick<FindingOutcomeRecord, "excerpt">): string | undefined {
  const text = outcome.excerpt?.trim();
  return text ? clipEmbeddingText(text) : undefined;
}

/** What an avoid rule is embedded as: title and body. */
export function ruleEmbeddingText(rule: Pick<ProfileRule, "title" | "body">): string {
  return clipEmbeddingText(`${rule.title.trim()}\n${rule.body.trim()}`);
}

/**
 * A rejected finding's path scope: the directory it was in (`src/views/invoice/**`);
 * a file at the repository root scopes to the whole project (`[]`). One file
 * alone was too narrow to ever match a later finding.
 */
export function rejectedFindingScope(path: string | undefined): string[] {
  const trimmed = path?.trim().replace(/^\/+/, "");
  if (!trimmed) return [];
  const slash = trimmed.lastIndexOf("/");
  return slash > 0 ? [`${trimmed.slice(0, slash)}/**`] : [];
}

/**
 * Whether a finding at `path` falls in a sample's scope. An empty scope (a
 * rule without globs) is the whole project; a finding without a path only
 * meets such project-wide samples.
 */
export function pathScopeIntersects(path: string | undefined, scope: readonly string[]): boolean {
  if (scope.length === 0) return true;
  if (!path) return false;
  return scope.some((pattern) => pattern === path || matchesPathGlob(pattern, path));
}

/**
 * §2.2.8 4: words that make a finding a security finding. The review protocol
 * has no `security` category (issue / suggestion / question / nitpick), so the
 * text is what tells. ASCII terms match as whole words, case-insensitively;
 * the others anywhere, ignoring spaces.
 */
export const PROFILE_FILTER_SECURITY_TERMS = [
  "注入", "SQL 注入", "命令注入", "XSS", "跨站脚本", "CSRF", "跨站请求伪造", "SSRF", "越权", "鉴权", "认证绕过", "绕过认证", "提权",
  "敏感信息", "密钥", "token 泄露", "凭证", "反序列化", "路径穿越", "目录穿越", "RCE", "远程代码执行", "权限",
  "injection", "SQL injection", "command injection", "cross-site scripting", "cross-site request forgery", "privilege escalation",
  "authorization", "authentication bypass", "auth bypass", "access control", "sensitive data", "secret", "credential", "token leak",
  "deserialization", "path traversal", "directory traversal", "remote code execution", "permission", "vulnerability", "漏洞",
] as const;

const SECURITY_PATTERNS: RegExp[] = PROFILE_FILTER_SECURITY_TERMS.map((term) => {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7f]+$/.test(term) ? new RegExp(`\\b${escaped}`, "i") : new RegExp(escaped, "i");
});

/** Whether a finding's title or body reads as a security finding. */
export function mentionsSecurity(comment: Pick<ReviewComment, "title" | "body">): boolean {
  const text = `${comment.title ?? ""}\n${comment.body}`;
  return SECURITY_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * §2.2.8 4: never filtered — a finding of severity high or critical (as the
 * review taxonomy normalises it), one whose text reads as a security finding,
 * or one citing a `must` rule the task was given.
 */
export function isFilterExempt(
  comment: Pick<ReviewComment, "title" | "body" | "category" | "severity" | "profileRuleIds">,
  context: { injectedSeqs: readonly number[]; mustSeqs: ReadonlySet<number> },
): boolean {
  const severity = canonicalSeverity(normalizeReviewTaxonomy(comment.category, comment.severity).severity);
  if (severity === "high" || severity === "critical") return true;
  if (mentionsSecurity(comment)) return true;
  return citedSeqs(comment.profileRuleIds, context.injectedSeqs).some((seq) => context.mustSeqs.has(seq));
}

/**
 * The sample that filters a finding: the most similar one at or above the
 * threshold whose scope the finding's path is in. `matches` come nearest
 * first; a near sample out of scope does not stop a farther one in scope.
 */
export function filteringMatch(
  matches: readonly ProfileEmbeddingMatch[],
  path: string | undefined,
  threshold: number,
): ProfileEmbeddingMatch | undefined {
  return [...matches]
    .sort((a, b) => b.similarity - a.similarity)
    .find((match) => match.similarity + 1e-9 >= threshold && pathScopeIntersects(path, match.sample.pathScope));
}

/** Moved to the kernel's diff-snippet.ts (1.2 M8a); re-exported for the tests that read it here. */
export { anchoredSnippet };

// Moved to the kernel's review-task-payload.ts (1.2 M5a); re-exported for the callers and tests that read them here.
export { outputFilterResultOf, withOutputFilterResult };

/** Where a sample came from, for the console: the MR of a rejected finding, the rule page of an avoid rule. */
export function sampleSource(
  sample: Pick<ProfileEmbeddingSample, "sourceKind" | "sourceId" | "text">,
  context: {
    outcomes: ReadonlyMap<string, Pick<FindingOutcomeRecord, "mergeRequestIid">>;
    rules: ReadonlyMap<string, Pick<ProfileRule, "seq">>;
    gitlabUrl?: string;
    projectPath?: string;
    consoleBaseUrl?: string;
    projectId: number;
  },
): ProfileFilteredSample {
  const base = { kind: sample.sourceKind, id: sample.sourceId, text: sample.text };
  if (sample.sourceKind === "avoid_rule") {
    const rule = context.rules.get(sample.sourceId);
    return {
      ...base,
      ...(rule ? { label: profileRuleId(rule.seq) } : {}),
      ...(rule && context.consoleBaseUrl !== undefined ? { url: `${context.consoleBaseUrl.replace(/\/$/, "")}/profile/${context.projectId}/rules/${rule.seq}` } : {}),
    };
  }
  const outcome = context.outcomes.get(sample.sourceId);
  return {
    ...base,
    ...(outcome ? { label: `!${outcome.mergeRequestIid}` } : {}),
    ...(outcome && context.gitlabUrl && context.projectPath
      ? { url: `${context.gitlabUrl.replace(/\/$/, "")}/${context.projectPath}/-/merge_requests/${outcome.mergeRequestIid}` }
      : {}),
  };
}

/** 30-day figures of the profile page, from the review tasks' payloads. */
export function outputFilterStats(
  tasks: ReadonlyArray<Pick<Task, "id" | "payload" | "createdAt">>,
  since: string,
): {
  filtered: number;
  restored: number;
  hits: Map<string, number>;
  lastFailure?: { at: string; taskId: string; message: string };
} {
  let filtered = 0;
  let restored = 0;
  const hits = new Map<string, number>();
  let lastFailure: { at: string; taskId: string; message: string } | undefined;
  for (const task of tasks) {
    const result = outputFilterResultOf(task.payload);
    if (!result) continue;
    if (result.error && (!lastFailure || result.at > lastFailure.at)) lastFailure = { at: result.at, taskId: task.id, message: result.error };
    if (result.at < since) continue;
    for (const finding of result.filteredFindings) {
      filtered += 1;
      if (finding.overriddenBy) restored += 1;
      const key = `${finding.sample.kind}\0${finding.sample.id}`;
      hits.set(key, (hits.get(key) ?? 0) + 1);
    }
  }
  return { filtered, restored, hits, ...(lastFailure ? { lastFailure } : {}) };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface ProfileOutputFilterDeps extends EmbeddingClientDeps {
  store: Pick<
    ProjectProfileStore,
    | "getProfileSettings"
    | "listProfileRules"
    | "listFindingOutcomes"
  > & Pick<
    ReviewViewStore,
    | "getReviewView"
  > & Pick<
    TaskLogStore,
    | "addLog"
  > & Partial<Pick<ProjectProfileStore, "profileEmbeddingStore">>;
  /** Overrides the task store's vector store (tests). */
  embeddings?: ProfileEmbeddingStore;
  gitlabUrl?: string;
  publicBaseUrl?: string;
  timeoutMs?: number;
}

export interface FilterReviewInput {
  task: Task;
  comments: readonly ReviewComment[];
  /**
   * The changed code around a finding, for the embedding text; optional. Handed over by the platform from the
   * review view's writeback hook (ports/review-lifecycle.ts DiffSnippetLookup, 1.2 M8a); it used to be read here by view id.
   */
  diffSnippet?: DiffSnippetLookup;
}

/** What the worker hands the reporter: the result to persist and the indexes to hold back. */
export interface FilterReviewOutcome {
  result: ProfileOutputFilterResult;
  indexes: number[];
}

export class ProfileOutputFilterService {
  private readonly embeddings: ProfileEmbeddingStore;

  constructor(private readonly deps: ProfileOutputFilterDeps) {
    this.embeddings = deps.embeddings ?? deps.store.profileEmbeddingStore?.() ?? new InMemoryProfileEmbeddingStore("unavailable");
  }

  embeddingStore(): ProfileEmbeddingStore {
    return this.embeddings;
  }

  readiness(): ProfileEmbeddingReadinessState {
    return this.embeddings.readiness();
  }

  ensureReady(force = false): Promise<ProfileEmbeddingReadinessState> {
    return this.embeddings.ensureReady({ force });
  }

  get clientDeps(): EmbeddingClientDeps {
    return this.deps;
  }

  /**
   * §2.2.8 before the writeback: undefined when the filter does not apply
   * (off, not ready, no findings). Otherwise a result — with `error` and no
   * filtered findings when anything failed (§2.2.10 放行). Never throws.
   */
  async filterReview(input: FilterReviewInput): Promise<FilterReviewOutcome | undefined> {
    const { task, comments } = input;
    // Only review findings are filtered; a fix or plan task's output is not a set of comments to suppress.
    if (comments.length === 0 || !task.mergeRequest || triggerTraits(task.trigger).mrContext !== "review") return undefined;
    let settings: ProfileSettings;
    try {
      settings = await this.deps.store.getProfileSettings(projectProfileScope(task.project.id));
    } catch {
      return undefined;
    }
    if (!settings.outputFilterEnabled) return undefined;
    const at = new Date().toISOString();
    const readiness = await this.embeddings.ensureReady().catch(() => this.embeddings.readiness());
    if (readiness.status !== "ready") {
      return this.letThrough(task, at, settings, `ProfileEmbedding 未就绪（${readinessLabel(readiness.status)}）`);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.run(input, settings, at),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`输出侧过滤超时（${this.deps.timeoutMs ?? PROFILE_FILTER_TIMEOUT_MS}ms）`)), this.deps.timeoutMs ?? PROFILE_FILTER_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      return this.letThrough(task, at, settings, error instanceof Error ? error.message : String(error));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async letThrough(task: Task, at: string, settings: ProfileSettings, message: string): Promise<FilterReviewOutcome> {
    await this.deps.store.addLog(task.id, "system", `warning: 项目画像输出侧过滤未生效，全部意见照常发布：${message}`).catch(() => undefined);
    return {
      result: { at, model: effectiveEmbeddingModel(settings), threshold: settings.outputFilterThreshold, checked: 0, filteredFindings: [], error: message.slice(0, 500) },
      indexes: [],
    };
  }

  private async run(input: FilterReviewInput, settings: ProfileSettings, at: string): Promise<FilterReviewOutcome> {
    const { task, comments } = input;
    const projectId = task.project.id;
    const model = await this.searchModel(projectId, effectiveEmbeddingModel(settings));
    const base = { at, model: model ?? effectiveEmbeddingModel(settings), threshold: settings.outputFilterThreshold };
    if (!model) {
      await this.log(task.id, "项目画像输出侧过滤：本项目还没有样本，全部意见照常发布");
      return { result: { ...base, checked: 0, filteredFindings: [] }, indexes: [] };
    }
    const rules = await this.deps.store.listProfileRules(projectProfileScope(projectId));
    const mustSeqs = new Set(rules.filter((rule) => rule.status === "active" && rule.strength === "must").map((rule) => rule.seq));
    const liveAvoid = new Map(rules.filter((rule) => rule.status === "active" && rule.strength === "avoid").map((rule) => [rule.id, rule]));
    const injectedSeqs = taskProfilePayload(task.payload)?.seqs ?? [];
    const candidates = comments
      .map((comment, index) => ({ comment, index }))
      .filter(({ comment }) => !isFilterExempt(comment, { injectedSeqs, mustSeqs }));
    if (candidates.length === 0) return { result: { ...base, checked: 0, filteredFindings: [] }, indexes: [] };

    const texts = candidates.map(({ comment }) => findingEmbeddingText(comment, input.diffSnippet?.(comment.location?.path, comment.location?.line)));
    const credential = await resolveEmbeddingCredential(this.deps, projectId, settings);
    const embedded = await modelCredentialsOf(this.deps.ports()).embed(credential, model, texts);
    await recordEmbeddingUsage(this.deps.store, task.id, { model, promptTokens: embedded.promptTokens, credentialId: credential.credentialId }).catch(() => undefined);

    const hits: Array<{ index: number; comment: ReviewComment; match: ProfileEmbeddingMatch }> = [];
    for (const [position, { comment, index }] of candidates.entries()) {
      const matches = (await this.embeddings.search(projectId, model, embedded.vectors[position]!, PROFILE_EMBEDDING_KNN))
        // A rule disabled or turned into something else since its vector was stored no longer filters (§2.2.10).
        .filter((match) => match.sample.sourceKind !== "avoid_rule" || liveAvoid.has(match.sample.sourceId));
      const match = filteringMatch(matches, comment.location?.path, settings.outputFilterThreshold);
      if (match) hits.push({ index, comment, match });
    }
    const outcomes = hits.some((hit) => hit.match.sample.sourceKind === "rejected_finding")
      ? new Map((await this.deps.store.listFindingOutcomes(projectId, { since: new Date(Date.now() - SAMPLE_WINDOW_DAYS * 2 * DAY_MS).toISOString() })).map((outcome) => [outcome.id, outcome]))
      : new Map<string, FindingOutcomeRecord>();
    const filteredFindings: ProfileFilteredFinding[] = hits.map(({ index, comment, match }) => {
      const { category, severity } = normalizeReviewTaxonomy(comment.category, comment.severity);
      return {
        index,
        title: comment.title ?? "",
        body: comment.body,
        ...(comment.location ? { path: comment.location.path, line: comment.location.line } : {}),
        ...(category ?? comment.category ? { category: category ?? comment.category } : {}),
        ...(severity ? { severity } : {}),
        similarity: Math.round(match.similarity * 1000) / 1000,
        sample: sampleSource(match.sample, {
          outcomes,
          rules: liveAvoid,
          projectId,
          ...(this.deps.gitlabUrl ? { gitlabUrl: this.deps.gitlabUrl } : {}),
          ...(task.project.pathWithNamespace ? { projectPath: task.project.pathWithNamespace } : {}),
          ...(this.deps.publicBaseUrl !== undefined ? { consoleBaseUrl: this.deps.publicBaseUrl } : {}),
        }),
      };
    });
    await this.log(task.id, `项目画像输出侧过滤：检查 ${candidates.length} 条（豁免 ${comments.length - candidates.length} 条），未发布 ${filteredFindings.length} 条（模型 ${model}，阈值 ${settings.outputFilterThreshold}，凭证 ${credential.label}）`);
    return {
      result: { ...base, checked: candidates.length, filteredFindings },
      indexes: filteredFindings.map((finding) => finding.index),
    };
  }

  /**
   * The model to search with (§2.2.10): the setting's once it has a vector for
   * every sample the project should have, otherwise the old model keeps
   * filtering while the new one catches up; undefined without samples.
   */
  async searchModel(projectId: number, preferred: string, now = new Date()): Promise<string | undefined> {
    const models = await this.embeddings.models(projectId);
    if (models.length === 0) return undefined;
    const [rules, outcomes] = await Promise.all([
      this.deps.store.listProfileRules(projectProfileScope(projectId)),
      this.deps.store.listFindingOutcomes(projectId, { since: new Date(now.getTime() - SAMPLE_WINDOW_DAYS * DAY_MS).toISOString() }),
    ]);
    return chooseSearchModel(models, preferred, wantedSamples(rules, outcomes).length);
  }

  private async log(taskId: string, message: string): Promise<void> {
    await this.deps.store.addLog(taskId, "system", message).catch(() => undefined);
  }

  /**
   * §2.2.10 sample maintenance, run by the harvest's phase 3 while the filter
   * is on: vectors for new rejected findings and live avoid rules, removal of
   * rules that are no longer live avoid rules, and — when the model changed —
   * the new model's vectors, the old model's rows going once it has every
   * sample. Usage goes on the harvest task. Never throws.
   */
  async syncSamples(projectId: number, taskId: string, now = new Date()): Promise<{ added: number; removed: number; error?: string }> {
    try {
      const settings = await this.deps.store.getProfileSettings(projectProfileScope(projectId));
      if (!settings.outputFilterEnabled) return { added: 0, removed: 0 };
      const readiness = await this.embeddings.ensureReady();
      if (readiness.status !== "ready") return { added: 0, removed: 0, error: `ProfileEmbedding 未就绪（${readinessLabel(readiness.status)}）` };
      const model = effectiveEmbeddingModel(settings);
      const [rules, outcomes, existing] = await Promise.all([
        this.deps.store.listProfileRules(projectProfileScope(projectId)),
        this.deps.store.listFindingOutcomes(projectId, { since: new Date(now.getTime() - SAMPLE_WINDOW_DAYS * DAY_MS).toISOString() }),
        this.embeddings.list(projectId),
      ]);
      const avoid = rules.filter((rule) => rule.status === "active" && rule.strength === "avoid");
      const liveAvoidIds = new Set(avoid.map((rule) => rule.id));
      const staleRuleIds = [...new Set(existing.filter((row) => row.sourceKind === "avoid_rule" && !liveAvoidIds.has(row.sourceId)).map((row) => row.sourceId))];
      const removed = await this.embeddings.deleteSources(projectId, "avoid_rule", staleRuleIds);

      const have = new Map(existing.filter((row) => row.model === model).map((row) => [`${row.sourceKind}\0${row.sourceId}`, row]));
      const wanted = wantedSamples(rules, outcomes);
      // A changed text (an edited rule) or scope (older rows scoped to one file) is recomputed like a missing sample.
      const missing = wanted.filter((item) => {
        const row = have.get(`${item.sourceKind}\0${item.sourceId}`);
        return row?.text !== clipEmbeddingText(item.text) || JSON.stringify(row.pathScope) !== JSON.stringify(item.pathScope);
      });
      const todo = missing.slice(0, PROFILE_SAMPLE_SYNC_LIMIT);
      let added = 0;
      if (todo.length > 0) {
        const credential: EmbeddingCredential = await resolveEmbeddingCredential(this.deps, projectId, settings);
        const embedded = await modelCredentialsOf(this.deps.ports()).embed(credential, model, todo.map((item) => item.text));
        await recordEmbeddingUsage(this.deps.store, taskId, { model, promptTokens: embedded.promptTokens, credentialId: credential.credentialId }).catch(() => undefined);
        for (const [position, item] of todo.entries()) {
          await this.embeddings.upsert({ projectId, ...item, model, embedding: embedded.vectors[position]! });
          added += 1;
        }
      }
      // The new model has every wanted sample: older models' rows are no longer needed.
      let dropped = 0;
      if (wanted.length > 0 && todo.length === missing.length) {
        for (const other of await this.embeddings.models(projectId)) {
          if (other.model !== model) dropped += await this.embeddings.deleteModel(projectId, other.model);
        }
      }
      return { added, removed: removed + dropped };
    } catch (error) {
      return { added: 0, removed: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

/** Every sample a project should have: its live avoid rules and its rejected findings (with text) of the window. */
export function wantedSamples(
  rules: readonly ProfileRule[],
  outcomes: readonly FindingOutcomeRecord[],
): Array<{ sourceKind: "rejected_finding" | "avoid_rule"; sourceId: string; text: string; pathScope: string[] }> {
  return [
    ...rules
      .filter((rule) => rule.status === "active" && rule.strength === "avoid")
      .map((rule) => ({ sourceKind: "avoid_rule" as const, sourceId: rule.id, text: ruleEmbeddingText(rule), pathScope: [...rule.pathGlobs] })),
    ...outcomes
      .filter((outcome) => outcome.outcome === "rejected")
      .flatMap((outcome) => {
        const text = outcomeEmbeddingText(outcome);
        return text ? [{ sourceKind: "rejected_finding" as const, sourceId: outcome.id, text, pathScope: rejectedFindingScope(outcome.path) }] : [];
      }),
  ];
}

/**
 * §2.2.10 model switch: the setting's model only once it has at least
 * `target` samples (every sample the project should have); until then the
 * other model with the most samples. With no other model, whatever the new
 * one already has.
 */
export function chooseSearchModel(
  models: ReadonlyArray<{ model: string; count: number }>,
  preferred: string,
  target: number,
): string | undefined {
  const own = models.find((entry) => entry.model === preferred)?.count ?? 0;
  if (own > 0 && own >= target) return preferred;
  const older = models.filter((entry) => entry.model !== preferred && entry.count > 0).sort((a, b) => b.count - a.count || a.model.localeCompare(b.model))[0];
  if (older) return older.model;
  return own > 0 ? preferred : undefined;
}

export function readinessLabel(status: ProfileEmbeddingReadiness): string {
  switch (status) {
    case "ready":
      return "就绪";
    case "extension_missing":
      return "数据库未安装 pgvector 扩展";
    case "unavailable":
      return "内存存储模式不支持";
    default:
      return "就绪检查失败";
  }
}

