import { decideReviewVisualVerification } from "../review-visual-verification.ts";
import { resolvePromptLanguage } from "../prompt-language.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";

import type { AgentName, ReviewViewDecisionSource } from "@ci-agent/shared";
import type { AppConfig } from "../config.ts";
import { resolveRunPreference, type PreferenceFieldSource } from "../preference-resolver.ts";
import { decideReviewAutoResolve } from "../review-auto-resolve.ts";
import { settingsRegistry } from "../settings/catalog.ts";
import { storedSettingValue } from "../settings/read-port.ts";
import type { SettingDefinition, SettingJsonValue } from "../settings/types.ts";
import type { TaskStore } from "../store.ts";
import type { CredentialResolution } from "../credential-resolver.ts";
import type { TaskLaunchGate } from "../task-launch-request.ts";
import { mergeSkillBindings, skillBindingChain, skillSourceProblem } from "../skills/resolver.ts";
import { parseQualifiedSkill } from "../skills/package.ts";
import { isSlotTextPrompt, type SkillBindingRecord, type SkillBindingScope, type SkillRef, type SlotBindingValue } from "../skills/types.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { isAgentAuthManager, parseProjectId, SCOPE_SETTINGS_ACCESS, SCOPE_SETTINGS_ACCESS_LABEL, ScopeGateError } from "./scope-gate.ts";

/**
 * `GET /api/projects/:projectId/settings/effective` (consolidation-plan-2026-11
 * §5 item 1.5): the value a project's next task uses for each console setting,
 * and the layer it comes from. Read-only.
 *
 * Only basic and advanced settings that reach a project are listed; internal
 * ones (every deployment variable among them) never are. Each value is worked
 * out by the resolver its feature already uses, so this route cannot disagree
 * with the feature. Settings without such a resolver here are listed under
 * `unresolved` with the reason instead of being guessed at.
 *
 * A capability module resolves its own settings and hands the resolver in
 * through `moduleSettings` (app.ts wires the review view's), so this kernel
 * route imports no module (tests/module-boundary.test.ts).
 *
 * Access is the review view settings' project gate: Developer on the project
 * (`SCOPE_SETTINGS_ACCESS`), or a system manager; a deployment without GitLab
 * OAuth runs its console open, as for every settings route.
 */

export type EffectiveSettingSource =
  | { layer: "deployment" | "operator" | "system" | "default" }
  | { layer: "group"; groupPath: string }
  | { layer: "project" };

export interface EffectiveSetting {
  key: string;
  owner: string;
  visibility: "basic" | "advanced";
  effect: string;
  value: SettingJsonValue;
  source: EffectiveSettingSource;
}

export interface EffectiveSettingsResponse {
  projectId: number;
  /** Assigned and slash reviews only. A selected native route may still lack the addon's image. */
  addonReviewBackend?: "docker" | "substrate";
  /** Null when no task recorded it and GitLab could not be asked or did not answer in time: the group layers are then not consulted. */
  projectPath: string | null;
  /** Where `projectPath` came from: a task of the project, GitLab (asked with the caller's token), or nowhere. */
  projectPathSource: "task" | "gitlab" | null;
  settings: EffectiveSetting[];
  unresolved: Array<{ key: string; reason: string }>;
}

export type Resolved = Pick<EffectiveSetting, "value" | "source">;

/** A module's settings for one project, by registry key, each worked out by the module's own resolver. */
export type ModuleSettingsResolver = (project: { id: number; pathWithNamespace: string }) => Promise<Record<string, Resolved>>;

export interface SettingsEffectiveRoutesDeps {
  store: Pick<
    TaskStore,
    "getSystemSettings" | "listGroupSettings" | "getProjectSettings" | "getKnownProjectPath" | "listRunPreferences" | "getProfileSettings" | "getProfileHarvestState" | "listSkillBindings" | "getSkillSource"
  >;
  config: Pick<AppConfig, "defaultAgent" | "agentAuthManagerUsers" | "codingAgentAddons">;
  addonReviewBackend?(project: { id: number; pathWithNamespace: string }): "docker" | "substrate";
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  moduleSettings?: readonly ModuleSettingsResolver[];
  /** The console's credential routing preview (`TaskLaunchGate`); absent when the deployment has no launch gate. */
  resolveScopeCredential?: TaskLaunchGate["resolveScopeCredential"];
  /**
   * The project's `path_with_namespace` read from GitLab with the caller's own
   * OAuth token, for a project no task has recorded a path for yet. A stopgap
   * until the connected-projects table planned for phase four records it.
   */
  projectPath?: (user: AuthenticatedGitLabUser, projectId: string, signal: AbortSignal) => Promise<string>;
}

/** The GitLab lookup gives up after this long: the route answers with the group layers unconsulted rather than hang on a slow GitLab. */
export const PROJECT_PATH_LOOKUP_TIMEOUT_MS = 5_000;

export function fromReviewView(source: ReviewViewDecisionSource): EffectiveSettingSource {
  if (source.layer === "group") return { layer: "group", groupPath: source.groupPath };
  return { layer: source.layer };
}

function fromPreference(source: PreferenceFieldSource | undefined): EffectiveSettingSource {
  if (!source) return { layer: "default" };
  if (source.source === "group" && source.ref) return { layer: "group", groupPath: source.ref };
  if (source.source === "project") return { layer: "project" };
  if (source.source === "system") return { layer: "system" };
  return { layer: "deployment" };
}

const NEAR_FIRST = ["project", "group", "system", "operator", "deployment", "default"] as const;

/** Deeper groups are nearer the project. */
const groupDepth = (source: EffectiveSettingSource) => (source.layer === "group" ? source.groupPath.split("/").length : 0);

/** The nearest of several layers; `default` when there are none. */
function nearest(sources: readonly EffectiveSettingSource[]): EffectiveSettingSource {
  return [...sources].sort((a, b) => NEAR_FIRST.indexOf(a.layer) - NEAR_FIRST.indexOf(b.layer) || groupDepth(b) - groupDepth(a))[0] ?? { layer: "default" };
}

/**
 * The credential the project's next task would run with, for the agent it
 * would use: identifiers only (credential, binding, method), never the label,
 * the owner or any material. `skipped` says why nearer bindings lost.
 */
function fromCredential(agent: string, resolution: CredentialResolution): Resolved {
  const skipped = resolution.exclusions.map((exclusion) => ({
    bindingId: exclusion.bindingId,
    credentialId: exclusion.credentialId,
    layer: exclusion.targetKind,
    ...(exclusion.targetKind === "group" && exclusion.targetRef ? { groupPath: exclusion.targetRef } : {}),
    reason: exclusion.reason,
  }));
  if (!resolution.ok) {
    return { value: { agent, status: resolution.retryable ? "unavailable" : "none", reason: resolution.reason, skipped }, source: { layer: "default" } };
  }
  const source: EffectiveSettingSource = resolution.source === "group" && resolution.layerRef
    ? { layer: "group", groupPath: resolution.layerRef }
    : { layer: resolution.source === "project" ? "project" : "system" };
  return {
    value: { agent, status: "resolved", credentialId: resolution.credentialId, bindingId: resolution.bindingId, method: resolution.method, skipped },
    source,
  };
}

function fromSkillScope(scope: SkillBindingScope): EffectiveSettingSource {
  if (scope.scopeKind === "group" && scope.scopeRef) return { layer: "group", groupPath: scope.scopeRef };
  return { layer: scope.scopeKind === "project" ? "project" : "system" };
}

/**
 * Whether a bound skill's package can be used, by the registry checks the
 * task resolver makes (`skillSourceProblem`) plus "never synced". Whether the
 * version's files are on the skill store is only known at launch.
 */
async function skillAvailability(store: SettingsEffectiveRoutesDeps["store"], ref: SkillRef): Promise<{ status: "ok" } | { status: "unavailable"; problem: string }> {
  const parsed = parseQualifiedSkill(ref.skill);
  if (!parsed) return { status: "unavailable", problem: "必须写成 <包名>:<技能名>" };
  const source = await store.getSkillSource(parsed.packageName);
  const problem = skillSourceProblem(ref, source) ?? (!(ref.pinnedSha ?? source?.currentSha) ? "技能包还没有同步过" : undefined);
  return problem ? { status: "unavailable", problem } : { status: "ok" };
}

/** What a slot holds, without the package incarnation id: a skill (with its pin, supplementary text and availability) or a text methodology. */
async function slotValue(store: SettingsEffectiveRoutesDeps["store"], value: SlotBindingValue | null): Promise<SettingJsonValue> {
  if (value === null) return null;
  if (isSlotTextPrompt(value)) return { text: value.text };
  return {
    skill: value.skill,
    ...(value.pinnedSha ? { pinnedSha: value.pinnedSha } : {}),
    ...(value.text ? { text: value.text } : {}),
    ...(await skillAvailability(store, value)),
  };
}

const sameScope = (row: SkillBindingScope, scope: SkillBindingScope) =>
  row.scopeKind === scope.scopeKind && (scope.scopeKind === "system" || (row.scopeRef ?? "") === (scope.scopeRef ?? ""));

/**
 * Slot skills by `mergeSkillBindings`, the merge every task uses: each slot
 * carries the layer that decided it. A slot a nearer layer set to null
 * (stop inheriting) is listed as null with that layer, since it decided the
 * result too. Extra skills accumulate with nearer removals, so their source
 * is the nearest layer that wrote any entry, removals included.
 */
async function skillResolvers(store: SettingsEffectiveRoutesDeps["store"], projectId: number, projectPath: string | null, rows: readonly SkillBindingRecord[]): Promise<Array<[string, Resolver]>> {
  const chain = skillBindingChain(projectId, projectPath ?? undefined);
  const merged = mergeSkillBindings(chain, rows);
  const ordered = chain.flatMap((scope) => rows.filter((row) => sameScope(row, scope)));
  const deciders = new Map<string, SkillBindingRecord>();
  for (const row of ordered) for (const role of Object.keys(row.roles ?? {})) if (!deciders.has(role)) deciders.set(role, row);
  const slots: Record<string, { value: SettingJsonValue; source: EffectiveSettingSource }> = {};
  for (const [role, row] of deciders) {
    const value = merged.roles[role] ?? null;
    slots[role] = { value: await slotValue(store, value), source: fromSkillScope(value ? merged.roleScopes[role]! : row) };
  }
  const extras = await Promise.all(merged.extraSkills.map(async (ref) => ({
    skill: ref.skill,
    ...(ref.pinnedSha ? { pinnedSha: ref.pinnedSha } : {}),
    ...(await skillAvailability(store, ref)),
  })));
  const nearestExtras = ordered.find((row) => (row.extraSkills ?? []).length > 0);
  return [
    ["skills.roles", () => ({ value: slots, source: nearest(Object.values(slots).map((slot) => slot.source)) })],
    ["skills.extra", () => ({ value: extras, source: nearestExtras ? fromSkillScope(nearestExtras) : { layer: "default" } })],
  ];
}

type Resolver = (setting: SettingDefinition) => Resolved;

interface Logger {
  warn(obj: unknown, msg: string): void;
}

async function projectResolvers(deps: SettingsEffectiveRoutesDeps, projectId: number, projectPath: string | null, log?: Logger): Promise<Map<string, Resolver>> {
  const { store, config } = deps;
  const project = { id: projectId, pathWithNamespace: projectPath ?? "" };
  const [moduleResults, visual, autoResolve, preference, profile, harvest, skillRows, projectSettings] = await Promise.all([
    Promise.all((deps.moduleSettings ?? []).map((resolve) => resolve(project))),
    decideReviewVisualVerification(store, project),
    decideReviewAutoResolve(store, project),
    resolveRunPreference({
      store,
      scope: { projectId: String(projectId), ...(projectPath ? { groupPath: projectPath.split("/").slice(0, -1).join("/") } : {}) },
      fallbackAgent: config.defaultAgent as AgentName | undefined,
    }),
    store.getProfileSettings({ scopeKind: "project", scopeRef: String(projectId) }),
    store.getProfileHarvestState(projectId),
    store.listSkillBindings(skillBindingChain(projectId, projectPath ?? undefined)),
    store.getProjectSettings(projectId),
  ]);
  const promptLanguage = await resolvePromptLanguage(store, project, projectSettings);
  const resolvers = new Map<string, Resolver>([
    ["runPreference.promptLanguage", () => promptLanguage],
    ["review.visualVerification", () => ({ value: visual.enabled, source: fromReviewView(visual.source) })],
    ["review.autoResolve", () => ({ value: autoResolve.enabled, source: fromReviewView(autoResolve.source) })],
    ["runPreference.defaultAgent", () => ({ value: preference.agent, source: fromPreference(preference.agentSource) })],
    // Model and effort resolve field by field, so each carries its own layer; the entry's source is the nearer one.
    ["runPreference.perAgent", () => {
      const fields = {
        ...(preference.model ? { model: { value: preference.model, source: fromPreference(preference.modelSource) } } : {}),
        ...(preference.effort ? { effort: { value: preference.effort, source: fromPreference(preference.effortSource) } } : {}),
      };
      return { value: fields, source: nearest(Object.values(fields).map((field) => field.source)) };
    }],
    ["credential.distribution", () => {
      const configured = projectSettings.credentialDistribution;
      const modes: Record<string, string> = {};
      for (const [id, mode] of Object.entries(configured ?? {})) {
        if (mode) modes[id] = mode;
      }
      return Object.keys(modes).length > 0
        ? { value: modes, source: { layer: "project" } }
        : { value: {}, source: { layer: "default" } };
    }],
    ...await skillResolvers(store, projectId, projectPath, skillRows),
  ]);
  if (deps.resolveScopeCredential && projectPath) {
    const resolution = await deps.resolveScopeCredential(preference.agent, { targetKind: "project", targetRef: String(projectId) }, projectPath)
      .catch((error: unknown): CredentialResolution => {
        // A GitLab outage comes back as a result; what throws is the store or the resolver itself.
        log?.warn({ err: error, projectId }, "effective settings: credential routing preview failed");
        return { ok: false, reason: "access_check_unavailable", retryable: true, exclusions: [] };
      });
    resolvers.set("credential.binding", () => fromCredential(preference.agent, resolution));
  }
  for (const results of moduleResults) {
    for (const [key, resolved] of Object.entries(results)) resolvers.set(key, () => resolved);
  }
  // Profile settings sit on the project alone. A row holds every column once
  // any of them was saved, so a stored value equal to the registered default
  // reads as the default: the project cannot be told to have chosen it.
  const profileRow = profile as unknown as Record<string, unknown>;
  const harvestRow = harvest as unknown as Record<string, unknown>;
  for (const setting of settingsRegistry.all) {
    const [storage] = setting.storage ?? [];
    if (setting.owner !== "profile" || !storage) continue;
    const row = storage.model === "ProfileSetting" ? profileRow : harvestRow;
    // The same rule the modules' settings read port uses (settings/read-port.ts), so the two never disagree.
    const { value, fromDefault } = storedSettingValue(setting, row[storage.field]);
    resolvers.set(setting.key, () => ({ value, source: { layer: fromDefault ? "default" : "project" } }));
  }
  return resolvers;
}

/** The path a task recorded wins; else GitLab, within the timeout; else none. */
async function lookUpProjectPath(
  deps: SettingsEffectiveRoutesDeps,
  projectId: number,
  user: AuthenticatedGitLabUser | undefined,
  log?: Logger,
): Promise<Pick<EffectiveSettingsResponse, "projectPath" | "projectPathSource">> {
  const known = await deps.store.getKnownProjectPath(projectId);
  if (known) return { projectPath: known, projectPathSource: "task" };
  if (!user || !deps.projectPath) return { projectPath: null, projectPathSource: null };
  // The abort cancels the GitLab request itself rather than leaving it to the
  // client's own 45 s timeout; the race answers even if a callback ignores it.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(undefined); }, PROJECT_PATH_LOOKUP_TIMEOUT_MS);
  });
  try {
    const path = await Promise.race([deps.projectPath(user, String(projectId), controller.signal), timeout]);
    if (path === undefined) log?.warn({ projectId }, "effective settings: GitLab project path lookup timed out");
    return path ? { projectPath: path, projectPathSource: "gitlab" } : { projectPath: null, projectPathSource: null };
  } catch (error) {
    if (controller.signal.aborted) log?.warn({ projectId }, "effective settings: GitLab project path lookup timed out");
    else log?.warn({ err: error, projectId }, "effective settings: GitLab project path lookup failed");
    return { projectPath: null, projectPathSource: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function effectiveSettings(
  deps: SettingsEffectiveRoutesDeps,
  projectId: number,
  log?: Logger,
  user?: AuthenticatedGitLabUser,
): Promise<EffectiveSettingsResponse> {
  const { projectPath, projectPathSource } = await lookUpProjectPath(deps, projectId, user, log);
  const resolvers = await projectResolvers(deps, projectId, projectPath, log);
  const unresolvedReason = (key: string): string => {
    if (key !== "credential.binding") return "尚未接入本接口";
    return deps.resolveScopeCredential ? "取不到项目路径（没有任务记录过，也没能向 GitLab 查到），群组层无从判断" : "此部署未接入凭证路由";
  };
  const response: EffectiveSettingsResponse = { projectId, projectPath, projectPathSource, settings: [], unresolved: [] };
  if (projectPath && deps.config.codingAgentAddons?.length && deps.addonReviewBackend) {
    response.addonReviewBackend = deps.addonReviewBackend({ id: projectId, pathWithNamespace: projectPath });
  }
  for (const setting of settingsRegistry.all) {
    if (setting.visibility === "internal" || !setting.scopes.includes("project")) continue;
    const resolve = resolvers.get(setting.key);
    if (!resolve) {
      response.unresolved.push({ key: setting.key, reason: unresolvedReason(setting.key) });
      continue;
    }
    const { value, source } = resolve(setting);
    response.settings.push({ key: setting.key, owner: setting.owner, visibility: setting.visibility, effect: setting.effect, value, source });
  }
  return response;
}

export function registerSettingsEffectiveRoutes(fastify: FastifyInstance, deps: SettingsEffectiveRoutesDeps): void {
  const { config, userAuth } = deps;

  /** The signed-in caller, or undefined on a deployment without OAuth. */
  const authorize = async (request: FastifyRequest, projectId: string): Promise<AuthenticatedGitLabUser | undefined> => {
    if (!userAuth.enabled) return undefined;
    const user: AuthenticatedGitLabUser | undefined = oauthUserFromRequest(request);
    if (!user) throw new ScopeGateError(401, "需要 GitLab 登录", "unauthorized");
    if (hasWriteScope(user) && isAgentAuthManager(user.username, config.agentAuthManagerUsers)) return user;
    const level = await userAuth.projectAccessLevel(user, projectId);
    if (level === "unavailable") throw new ScopeGateError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    if (level < SCOPE_SETTINGS_ACCESS) throw new ScopeGateError(403, `需要该项目的 ${SCOPE_SETTINGS_ACCESS_LABEL} 及以上权限`, "forbidden");
    return user;
  };

  fastify.get<{ Params: { projectId: string } }>("/api/projects/:projectId/settings/effective", async (request, reply) => {
    try {
      const projectId = parseProjectId(request.params.projectId);
      const user = await authorize(request, projectId);
      return await effectiveSettings(deps, Number(projectId), request.log, user);
    } catch (error) {
      if (error instanceof ScopeGateError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      throw error;
    }
  });
}
