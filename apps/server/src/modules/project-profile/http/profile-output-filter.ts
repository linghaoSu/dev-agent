/**
 * The output filter's console API (docs/design/project-profile-design.md
 * §2.2.8, §2.2.10), registered by `registerProjectProfileRoutes` with its
 * access helpers:
 *
 *   GET  /api/projects/:id/profile/output-filter            Reporter: status, 30-day figures, samples
 *   GET  /api/projects/:id/profile/embedding-options        Maintainer: credentials and models to pick from
 *   POST /api/projects/:id/profile/filtered/:taskId/:index/restore
 *                                                           Maintainer: 「这条不该被过滤」
 *
 * Turning the filter on is validated by the settings route through
 * `outputFilterEnableBlocker`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  DEFAULT_PROFILE_EMBEDDING_MODEL,
  type ProfileEmbeddingCredentialOption,
  type ProfileEmbeddingOptions,
  type ProfileOutputFilterView,
  type ProfileRole,
  type ProfileSettings,
  type Task,
} from "@ci-agent/shared";

import type { AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";
import {
  effectiveEmbeddingModel,
  resolveEmbeddingCredential,
  type EmbeddingCredential,
} from "../embedding-client.ts";
import { embeddingDisabledReason, projectBindingTargets, reviewCredentialOf, suspendedForEmbedding, type ModelCredentialDeps } from "../../../model-credentials.ts";
import { modelCredentialsOf } from "../../../module-port-access.ts";
import {
  outputFilterResultOf,
  outputFilterStats,
  readinessLabel,
  sampleSource,
  withOutputFilterResult,
  type ProfileOutputFilterService,
} from "../output-filter.ts";
import { projectProfileScope, ProfileValidationError } from "../../../project-profile.ts";
import { REVIEW_TRIGGERS } from "../../../trigger-traits.ts";
import type { AgentCredentialRecord, AgentCredentialStore, AuditAction, ProjectProfileStore, TaskQueueStore } from "../../../store.ts";
import { ScopeGateError } from "../../../http/scope-gate.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const PROFILE_FILTER_STATS_DAYS = 30;
/** Review tasks per trigger read for the 30-day figures. */
const STATS_TASKS_PER_TRIGGER = 500;
const SAMPLES_SHOWN = 50;

export type OutputFilterStore = Pick<
  TaskQueueStore,
  | "listProjectTasksByTrigger"
  | "getKnownProjectPath"
  | "getTask"
  | "updateTask"
> & Pick<
  ProjectProfileStore,
  | "getProfileSettings"
  | "listProfileRules"
  | "listFindingOutcomes"
> & Pick<
  AgentCredentialStore,
  | "getCredential"
  | "listCredentialsByOwner"
  | "listCredentialBindingsForTargets"
>;

export interface OutputFilterRouteContext {
  store: OutputFilterStore;
  gitlab?: ModelCredentialDeps["gitlab"];
  service?: ProfileOutputFilterService;
  /** Publishes a restored finding (the GitLab reporter). */
  reporter?: {
    publishRestoredFinding(
      task: Task,
      finding: { title?: string; body: string; category?: string; severity?: string; path?: string; line?: number },
      restoredBy: string | undefined,
    ): Promise<{ noteUrl?: string }>;
  };
  gitlabUrl: string;
  publicBaseUrl?: string;
  now: () => Date;
  authorize: (request: FastifyRequest, projectId: string, needed: ProfileRole) => Promise<{ user?: AuthenticatedGitLabUser; role: ProfileRole; asSystemManager: boolean }>;
  audit: (
    caller: { user?: AuthenticatedGitLabUser; role: ProfileRole; asSystemManager: boolean },
    action: AuditAction,
    projectId: number,
    result: string,
    detail?: string,
  ) => Promise<void>;
  guard: <T>(reply: FastifyReply, run: () => Promise<T>) => Promise<T | FastifyReply>;
  parseProjectId: (raw: string | undefined) => string;
  /** Whether user auth is on: without it every credential row is offered. */
  userAuthEnabled: boolean;
}

/**
 * Why the filter cannot be turned on with these settings: pgvector not ready
 * (re-checked now) or no usable embedding credential. Undefined when it can.
 */
export async function outputFilterEnableBlocker(
  context: Pick<OutputFilterRouteContext, "service">,
  projectId: number,
  settings: Pick<ProfileSettings, "embeddingCredentialId">,
): Promise<{ code: string; error: string } | undefined> {
  const service = context.service;
  if (!service) return { code: "output_filter_unavailable", error: "部署没有启用输出侧过滤" };
  const readiness = await service.ensureReady(true);
  if (readiness.status !== "ready") {
    return {
      code: readiness.status === "extension_missing" ? "pgvector_missing" : "pgvector_unavailable",
      error: readiness.status === "extension_missing"
        ? "数据库未安装 pgvector 扩展，无法开启输出侧过滤"
        : `输出侧过滤的向量表未就绪：${readiness.detail ?? readinessLabel(readiness.status)}`,
    };
  }
  try {
    await resolveEmbeddingCredential(service.clientDeps, projectId, settings);
  } catch (error) {
    return { code: "embedding_credential_unavailable", error: error instanceof Error ? error.message : String(error) };
  }
  return undefined;
}

/** The credentials a caller may pick: their own, and those bound to this project, its groups or the system. */
export async function embeddingCredentialOptions(
  store: OutputFilterStore,
  projectId: number,
  user: AuthenticatedGitLabUser | undefined,
  gitlab?: ModelCredentialDeps["gitlab"],
): Promise<{ options: ProfileEmbeddingCredentialOption[]; rows: Map<string, AgentCredentialRecord> }> {
  const rows = new Map<string, AgentCredentialRecord>();
  const sources = new Map<string, ProfileEmbeddingCredentialOption["source"]>();
  if (user) {
    for (const row of await store.listCredentialsByOwner(user.id)) {
      rows.set(row.id, row);
      sources.set(row.id, "own");
    }
  }
  for (const binding of await store.listCredentialBindingsForTargets(await projectBindingTargets(projectId, gitlab))) {
    if (sources.has(binding.credentialId) || suspendedForEmbedding(binding)) continue;
    const row = await store.getCredential(binding.credentialId);
    if (!row) continue;
    rows.set(row.id, row);
    sources.set(row.id, binding.targetKind === "project" ? "project" : binding.targetKind === "group" ? "group" : "system");
  }
  const review = await reviewCredentialOf(store, projectId);
  const options = [...rows.values()].map((row): ProfileEmbeddingCredentialOption => {
    const reason = embeddingDisabledReason(row);
    return {
      id: row.id,
      label: row.label,
      method: row.method,
      ownerUsername: row.ownerUsername,
      source: sources.get(row.id) ?? "own",
      ...(review?.credentialId === row.id ? { reviewCredential: true as const } : {}),
      ...(reason ? { disabledReason: reason } : {}),
    };
  });
  const rank = (option: ProfileEmbeddingCredentialOption) => (option.disabledReason ? 1 : 0);
  options.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  return { options, rows };
}

/** In-flight restores, so a double click cannot publish a finding twice. */
const restoring = new Set<string>();

export function registerOutputFilterRoutes(fastify: FastifyInstance, context: OutputFilterRouteContext): void {
  const { store, guard, authorize, audit } = context;

  /** The newest review tasks: the 30-day figures and the latest failure are read from their payloads. */
  const recentReviewTasks = async (projectId: number): Promise<Task[]> =>
    (await Promise.all([...REVIEW_TRIGGERS].map((trigger) => store.listProjectTasksByTrigger(projectId, trigger, STATS_TASKS_PER_TRIGGER)))).flat();

  fastify.get("/api/projects/:projectId/profile/output-filter", async (request, reply) =>
    guard(reply, async (): Promise<ProfileOutputFilterView> => {
      const projectId = context.parseProjectId((request.params as { projectId?: string }).projectId);
      const caller = await authorize(request, projectId, "reporter");
      const id = Number(projectId);
      const now = context.now();
      const since = new Date(now.getTime() - PROFILE_FILTER_STATS_DAYS * DAY_MS).toISOString();
      const scope = projectProfileScope(id);
      const [settings, rules, projectPath] = await Promise.all([
        store.getProfileSettings(scope),
        store.listProfileRules(scope),
        store.getKnownProjectPath(id),
      ]);
      const service = context.service;
      // The page shows the cached state; a never-run check (in-memory store, a failed startup) is tried once here.
      let readiness = service?.readiness() ?? { status: "unavailable" as const, detail: "部署没有启用输出侧过滤" };
      if (service && readiness.status === "error" && !readiness.checkedAt) readiness = await service.ensureReady();
      const stats = outputFilterStats(await recentReviewTasks(id), since);
      const effectiveModel = effectiveEmbeddingModel(settings);
      let effectiveCredential: ProfileOutputFilterView["effectiveCredential"];
      if (service) {
        try {
          const credential = await resolveEmbeddingCredential(service.clientDeps, id, settings);
          effectiveCredential = { id: credential.credentialId, label: credential.label, method: credential.kind === "copilot" ? "copilot" : credential.method };
        } catch {
          effectiveCredential = undefined;
        }
      }
      let samples: ProfileOutputFilterView["samples"] = [];
      let sampleCount = 0;
      if (service && readiness.status === "ready") {
        const model = (await service.searchModel(id, effectiveModel)) ?? effectiveModel;
        const rows = await service.embeddingStore().list(id, { model });
        sampleCount = rows.length;
        const outcomes = new Map((await store.listFindingOutcomes(id)).map((outcome) => [outcome.id, outcome]));
        const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
        samples = rows
          .map((row) => {
            const source = sampleSource(row, {
              outcomes,
              rules: ruleById,
              projectId: id,
              gitlabUrl: context.gitlabUrl,
              ...(projectPath ? { projectPath } : {}),
              // Console-relative: the page links the rule within the console.
              consoleBaseUrl: "",
            });
            return {
              id: row.id,
              kind: row.sourceKind,
              sourceId: row.sourceId,
              text: row.text,
              ...(source.label ? { label: source.label } : {}),
              ...(source.url ? { url: source.url } : {}),
              model: row.model,
              weight: row.weight,
              hits30d: stats.hits.get(`${row.sourceKind}\0${row.sourceId}`) ?? 0,
            };
          })
          .sort((a, b) => b.hits30d - a.hits30d || b.weight - a.weight)
          .slice(0, SAMPLES_SHOWN);
      }
      return {
        projectId: id,
        role: caller.role,
        readiness: readiness.status,
        ...(readiness.detail && readiness.status !== "ready" ? { readinessDetail: readiness.detail } : {}),
        enabled: settings.outputFilterEnabled,
        threshold: settings.outputFilterThreshold,
        ...(settings.embeddingCredentialId ? { embeddingCredentialId: settings.embeddingCredentialId } : {}),
        ...(settings.embeddingModel ? { embeddingModel: settings.embeddingModel } : {}),
        ...(effectiveCredential ? { effectiveCredential } : {}),
        effectiveModel,
        since,
        filtered30d: stats.filtered,
        restored30d: stats.restored,
        overrideRate: stats.filtered > 0 ? stats.restored / stats.filtered : null,
        sampleCount,
        samples,
        ...(stats.lastFailure ? { lastFailure: stats.lastFailure } : {}),
      };
    }));

  fastify.get("/api/projects/:projectId/profile/embedding-options", async (request, reply) =>
    guard(reply, async (): Promise<ProfileEmbeddingOptions> => {
      const projectId = context.parseProjectId((request.params as { projectId?: string }).projectId);
      const caller = await authorize(request, projectId, "maintainer");
      const id = Number(projectId);
      const query = request.query as { credentialId?: string };
      const settings = await store.getProfileSettings(projectProfileScope(id));
      const { options, rows } = await embeddingCredentialOptions(store, id, caller.user, context.gitlab);
      const service = context.service;
      let defaultCredential: EmbeddingCredential | undefined;
      if (service) {
        const selected = await resolveEmbeddingCredential(service.clientDeps, id, {}).catch(() => undefined);
        if (selected && rows.has(selected.credentialId)) defaultCredential = selected;
      }
      const wanted = typeof query.credentialId === "string" && query.credentialId ? query.credentialId : settings.embeddingCredentialId;
      let credential: EmbeddingCredential | undefined;
      let modelsError: string | undefined;
      if (wanted) {
        const row = rows.get(wanted);
        if (!row) modelsError = "你看不到这个凭证";
        else if (embeddingDisabledReason(row)) modelsError = embeddingDisabledReason(row);
        else credential = row.method === "copilot" ? { kind: "copilot", credentialId: row.id, label: row.label } : { kind: "gateway", credentialId: row.id, label: row.label, method: row.method };
      } else {
        credential = defaultCredential;
      }
      let models: Array<{ id: string; name?: string }> = [];
      if (credential && service) {
        try {
          models = await modelCredentialsOf(service.clientDeps.ports()).listEmbeddingModels(credential);
        } catch (error) {
          modelsError = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        credentials: options,
        ...(defaultCredential?.credentialId ? { defaultCredentialId: defaultCredential.credentialId } : {}),
        ...(credential?.credentialId ? { credentialId: credential.credentialId } : {}),
        models,
        ...(modelsError ? { modelsError } : {}),
        defaultModel: DEFAULT_PROFILE_EMBEDDING_MODEL,
      };
    }));

  fastify.post("/api/projects/:projectId/profile/filtered/:taskId/:index/restore", async (request, reply) =>
    guard(reply, async () => {
      const params = request.params as { projectId?: string; taskId?: string; index?: string };
      const projectId = context.parseProjectId(params.projectId);
      const caller = await authorize(request, projectId, "maintainer");
      const id = Number(projectId);
      const index = Number(params.index);
      if (!Number.isInteger(index) || index < 0) throw new ProfileValidationError("index 必须是非负整数");
      const taskId = params.taskId ?? "";
      const task = await store.getTask(taskId);
      if (!task || task.project.id !== id) throw new ScopeGateError(404, "任务不存在", "task_not_found");
      const finding = outputFilterResultOf(task.payload)?.filteredFindings.find((item) => item.index === index);
      if (!finding) throw new ScopeGateError(404, "这条意见没有被过滤", "filtered_finding_not_found");
      if (finding.overriddenBy) {
        return reply.code(409).send({ error: `这条意见已由 ${finding.overriddenBy.username ? `@${finding.overriddenBy.username}` : "维护者"} 恢复`, code: "already_restored", overriddenBy: finding.overriddenBy });
      }
      const key = `${taskId}\0${index}`;
      if (restoring.has(key)) return reply.code(409).send({ error: "正在恢复这条意见", code: "restore_in_progress" });
      if (!context.reporter) throw new ScopeGateError(503, "部署没有配置 GitLab 客户端", "gitlab_unavailable");
      restoring.add(key);
      try {
        const username = caller.user?.username;
        let published: { noteUrl?: string };
        try {
          published = await context.reporter.publishRestoredFinding(task, finding, username);
        } catch (error) {
          throw new ScopeGateError(502, `补发到 GitLab 失败：${error instanceof Error ? error.message : String(error)}`, "gitlab_unavailable");
        }
        const at = context.now().toISOString();
        let weight: number | undefined;
        const embeddings = context.service?.embeddingStore();
        if (embeddings && embeddings.readiness().status === "ready") {
          weight = await embeddings.halveWeight(id, finding.sample.kind, finding.sample.id).catch(() => undefined);
        }
        const latest = (await store.getTask(taskId)) ?? task;
        const result = outputFilterResultOf(latest.payload)!;
        const overriddenBy = { ...(username ? { username } : {}), at, ...(published.noteUrl ? { noteUrl: published.noteUrl } : {}) };
        const next = {
          ...result,
          filteredFindings: result.filteredFindings.map((item) => (item.index === index ? { ...item, overriddenBy } : item)),
        };
        await store.updateTask(taskId, { payload: withOutputFilterResult(latest.payload, next) });
        await audit(
          caller,
          "profile_filter_override",
          id,
          `${taskId}#${index}`,
          `恢复「${finding.title || finding.body.slice(0, 40)}」；样本 ${finding.sample.label ?? finding.sample.id} 权重${weight !== undefined ? `减半为 ${weight}` : "未变（样本不在或向量表未就绪）"}`,
        );
        return { finding: { ...finding, overriddenBy }, ...(weight !== undefined ? { sampleWeight: weight } : {}) };
      } finally {
        restoring.delete(key);
      }
    }));
}

/** Validation of `embeddingCredentialId` in a settings patch: the caller must be able to see it. */
export async function assertEmbeddingCredentialVisible(
  store: OutputFilterStore,
  projectId: number,
  user: AuthenticatedGitLabUser | undefined,
  credentialId: string,
  userAuthEnabled: boolean,
  gitlab?: ModelCredentialDeps["gitlab"],
): Promise<void> {
  if (!userAuthEnabled) {
    const row = await store.getCredential(credentialId);
    if (!row) throw new ProfileValidationError("embedding 凭证不存在");
    const reason = embeddingDisabledReason(row);
    if (reason) throw new ProfileValidationError(`该凭证不能用于 embedding：${reason}`);
    return;
  }
  const { rows } = await embeddingCredentialOptions(store, projectId, user, gitlab);
  const row = rows.get(credentialId);
  if (!row) throw new ScopeGateError(403, "只能选择你自己的、或绑定到本项目 / 所在 group / 系统的凭证", "forbidden");
  const reason = embeddingDisabledReason(row);
  if (reason) throw new ProfileValidationError(`该凭证不能用于 embedding：${reason}`);
}

