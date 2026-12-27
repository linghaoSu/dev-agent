import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { PROMPT_LANGUAGES, type AgentName, type PromptLanguage } from "@ci-agent/shared";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import { configuredAgents } from "../coding-agent-addons.ts";
import { DefaultAgentSelectionError, isAgentName, type DefaultAgentSelection } from "../default-agent.ts";
import { isCustomProviderMethod } from "../custom-provider.ts";
import { assertAgentModelChoice, getModelSelection, replaceModelSelection } from "../model-selection.ts";
import { groupPathFromProjectPath } from "../preference-resolver.ts";
import { previewPromptLanguage, readPromptLanguageSettings, type PromptLanguageScope } from "../prompt-language.ts";
import type { ProviderConfigInput } from "../provider-config.ts";
import type { TaskLaunchGate } from "../task-launch-request.ts";
import { ProviderAuthError } from "../provider-auth.ts";
import {
  mirrorSystemPreference,
  resolveModelSelection,
  resolveSystemDefaultAgent,
  systemRowPreferred,
} from "../run-preference.ts";
import {
  RunPreferenceInputError,
  type RunPreferencePatch,
  type RunPreferenceRecord,
  type RunPreferenceScope,
  type RunPreferenceScopeKind,
  type TaskStore,
} from "../store.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { isAgentAuthManager, parseGroupPath, parseProjectId, SCOPE_SETTINGS_ACCESS, ScopeGateError } from "./scope-gate.ts";

// Same sentinel as the credential binding routes: AuditEvent predates
// service-wide resources and requires a project id.
const GLOBAL_PREFERENCE_AUDIT_PROJECT_ID = 0;
const languagePatch = z.object({ promptLanguage: z.enum(PROMPT_LANGUAGES).nullable() }).strict();
const languagePreview = z.enum([...PROMPT_LANGUAGES, "inherit"] as const);

/** Store shape a run preference choice crosses the wire in; `effort` per P1b-1 D1. */
export interface PreferenceChoiceBody {
  model?: string | null;
  effort?: string | null;
}

export interface PreferenceBody {
  defaultAgent?: AgentName | null;
  perAgent?: Partial<Record<AgentName, PreferenceChoiceBody | null>> | null;
}

export type PreferenceValueSource = "row" | "legacyFile" | "unset";

/** GET / PUT share one shape; an absent row is 200 with every field null. */
export interface PreferenceView {
  projectPath?: string;
  scopeKind: RunPreferenceScopeKind;
  scopeRef: string | null;
  defaultAgent: AgentName | null;
  perAgent: Partial<Record<AgentName, { model: string | null; effort: string | null }>> | null;
  updatedByUserId: number | null;
  updatedAt: string | null;
  /** system PUT only, when the row write failed; the legacy files were written. */
  preferenceMirrorFailed?: true;
  /**
   * system PUT only. Names the legacy targets this deployment cannot mirror
   * into, per target: a deployment may have a provider directory but no
   * default-agent selection, and the console must not report the half that DID
   * land as skipped.
   */
  legacyMirrorSkipped?: { models?: true; defaultAgent?: true };
  /**
   * system scope only. Tells the console whether a value comes from the
   * database row or from `models.json` / `default-agent.json` (the fallback
   * when no store is wired or the row mirror has degraded).
   */
  effectiveSource?: {
    defaultAgent: PreferenceValueSource;
    perAgent: Partial<Record<AgentName, PreferenceValueSource>>;
  };
  /**
   * system scope only, under `legacy`: the row holds a value the files do not,
   * and a launch will ignore it. The console should offer to re-save rather
   * than show a value nothing will use.
   */
  legacyRowShadowed?: true;
  /**
   * False when a preference saved on the project / group layers will not
   * take part in a launch at all — this process degraded its mirror write.
   * The console must say so rather than let a save look effective.
   */
  layeredPreferenceEffective: boolean;
  /**
   * Set whenever the false above comes from an in-process mirror degradation,
   * so the console sends the operator to the logs.
   */
  preferenceMirrorDegraded?: true;
  /** Project/group only: effective credential routes (including inherited ones) supply these models. */
  providerRoutedAgents?: AgentName[];
}

/** The two read-only booleans every preference view carries (D8). */
interface PreferenceFlags {
  layeredPreferenceEffective: boolean;
  preferenceMirrorDegraded?: true;
}

/** `scopeRef` is carried so a page can render "生效：x（fe/alpha）". */
export type PreferenceSource =
  | { scopeKind: RunPreferenceScopeKind; scopeRef: string | null }
  | { scopeKind: "default"; scopeRef: null };

export interface EffectivePreferenceView {
  defaultAgent: { value: AgentName | null; source: PreferenceSource };
  perAgent: Partial<Record<AgentName, {
    model: { value: string | null; source: PreferenceSource };
    effort: { value: string | null; source: PreferenceSource };
  }>>;
  /** The layers that actually took part, nearest first. */
  chain: Array<{ scopeKind: RunPreferenceScopeKind; scopeRef: string | null }>;
  /** Set when a project's parent could not be included after checking group access. */
  groupPathMissing?: true;
  /** See `PreferenceView.layeredPreferenceEffective`. */
  layeredPreferenceEffective: boolean;
  /** See `PreferenceView.preferenceMirrorDegraded`. */
  preferenceMirrorDegraded?: true;
}

export interface PreferenceRoutesDeps {
  store: Pick<TaskStore, "getRunPreference" | "listRunPreferences" | "upsertRunPreference" | "createAuditEvent"
    | "getSystemSettings" | "updateSystemSettings" | "listGroupSettings" | "updateGroupSettings"
    | "getProjectSettings" | "updateProjectSettings" | "listPromptLanguageOverrides" | "listConnectedProjects">;
  config: Pick<AppConfig, "codingAgentAddons" | "gitlabUrl" | "agentAuthManagerUsers" | "defaultAgent">;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessWithPath" | "groupAccessLevel">;
  /** Absent means this deployment cannot persist a default agent; the mirror is skipped, not refused. */
  defaultAgentSelection?: Pick<DefaultAgentSelection, "set" | "reset" | "snapshot">;
  /** Injected for tests; production passes `() => providerConfigInput(config)`. */
  providerInput: () => ProviderConfigInput;
  /** True when enforce routing already supplies opencode's required model. */
  systemOpencodeModelMapped?: () => Promise<boolean>;
  resolveScopeCredential?: TaskLaunchGate["resolveScopeCredential"];
}

class PreferenceRouteError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string) {
    super(message);
  }
}

/** A resolved scope plus the audit metadata it implies. */
interface PreferenceTarget {
  projectPath?: string;
  scope: RunPreferenceScope;
  scopeRef: string | null;
  auditProjectId: number;
}

const systemTarget: PreferenceTarget = {
  scope: { scopeKind: "system" },
  scopeRef: null,
  auditProjectId: GLOBAL_PREFERENCE_AUDIT_PROJECT_ID,
};

/** The whole PUT body, already validated and flattened to "replace everything". */
interface ReplacementPatch {
  defaultAgent: AgentName | null;
  perAgent: Record<AgentName, { model: string | null; effort: string | null } | null>;
}

export function registerPreferenceRoutes(fastify: FastifyInstance, deps: PreferenceRoutesDeps): void {
  const { store, config, userAuth } = deps;
  const agents = configuredAgents(config);

  const requireUser = (request: FastifyRequest): AuthenticatedGitLabUser => {
    if (!userAuth.enabled) {
      throw new PreferenceRouteError(503, "该作用域的运行偏好需要配置 GitLab OAuth", "oauth_required");
    }
    const user = oauthUserFromRequest(request);
    if (!user) throw new PreferenceRouteError(401, "需要 GitLab 登录", "unauthorized");
    return user;
  };

  const requireLevel = (level: number | "unavailable"): void => {
    if (level === "unavailable") {
      throw new PreferenceRouteError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    }
    if (level < SCOPE_SETTINGS_ACCESS) {
      throw new PreferenceRouteError(403, "需要该范围的 Developer 及以上权限", "forbidden");
    }
  };

  /**
   * Mirrors `app.ts`'s `isAgentAuthManager`: a deployment without OAuth runs
   * the console open by design, and reads stay open to any signed-in user so a
   * non-manager sees real values behind a lock instead of a blank form.
   */
  const requireSystemWrite = (request: FastifyRequest): AuthenticatedGitLabUser | undefined => {
    if (!userAuth.enabled) return undefined;
    const user = oauthUserFromRequest(request);
    if (!user || !hasWriteScope(user) || !isAgentAuthManager(user.username, config.agentAuthManagerUsers)) {
      throw new PreferenceRouteError(403, "需要凭证管理员权限", "forbidden");
    }
    return user;
  };

  const requireSystemRead = (request: FastifyRequest): AuthenticatedGitLabUser | undefined => {
    if (!userAuth.enabled) return undefined;
    return requireUser(request);
  };

  const verifiedProjectPath = async (user: AuthenticatedGitLabUser, id: string) => {
    const { path, level } = await userAuth.projectAccessWithPath(user, id);
    requireLevel(level);
    if (!path) throw new PreferenceRouteError(503, "暂时无法读取项目所属群组，请稍后重试", "access_check_unavailable");
    return path;
  };

  const resolveTarget = async (
    request: FastifyRequest,
    scopeKind: "project" | "group",
  ): Promise<{ user: AuthenticatedGitLabUser; target: PreferenceTarget }> => {
    const user = requireUser(request);
    if (scopeKind === "project") {
      const projectId = parseProjectId((request.params as { projectId?: string }).projectId);
      const projectPath = await verifiedProjectPath(user, projectId);
      return {
        user,
        target: {
          projectPath,
          scope: { scopeKind: "project", scopeRef: projectId },
          scopeRef: projectId,
          auditProjectId: Number(projectId),
        },
      };
    }
    const groupPath = parseGroupPath((request.params as { groupPath?: string }).groupPath);
    requireLevel(await userAuth.groupAccessLevel(user, groupPath));
    return {
      user,
      target: {
        scope: { scopeKind: "group", scopeRef: groupPath },
        scopeRef: groupPath,
        auditProjectId: GLOBAL_PREFERENCE_AUDIT_PROJECT_ID,
      },
    };
  };

  /** The precedence inputs `run-preference.ts` needs, in one place. */
  const systemSource = () => ({ store });

  /**
   * D8. `systemRowPreferred` now only reflects whether this process's row
   * mirror has degraded; the console
   * surfaces that as `preferenceMirrorDegraded` so the operator knows to check
   * the logs.
   */
  const preferenceFlags = (): PreferenceFlags => {
    const source = systemSource();
    const effective = systemRowPreferred(source);
    return {
      layeredPreferenceEffective: effective,
      ...(!effective ? { preferenceMirrorDegraded: true as const } : {}),
    };
  };

  /**
   * The system scope's values as the NEXT LAUNCH would see them. Values come
   * from `resolveModelSelection` / `resolveSystemDefaultAgent` rather than a
   * merge written here: a second copy of the precedence rule would drift, and
   * under `legacy` the row is deliberately ignored — showing it would promise a
   * value no task will actually get.
   */
  const readSystemView = async (): Promise<PreferenceView> => {
    const input = deps.providerInput();
    const source = systemSource();
    // A corrupt `models.json` throws ProviderAuthError(503) here on purpose:
    // startup fails on the same file, so reporting "未设置" would hide it.
    const [row, file, resolved] = await Promise.all([
      store.getRunPreference({ scopeKind: "system" }).catch(() => undefined),
      getModelSelection(input),
      resolveModelSelection(source, input),
    ]);
    const preferRow = systemRowPreferred(source);

    const snapshot = deps.defaultAgentSelection?.snapshot();
    const deploymentDefault = snapshot?.deploymentDefault ?? config.defaultAgent;
    // `deployment` means nobody chose in the console; reporting it as a
    // configured value would make the reset button look like a no-op.
    const consoleAgent = snapshot?.source === "console" ? snapshot.agent : null;
    const adopted = await resolveSystemDefaultAgent(
      source,
      consoleAgent ?? deploymentDefault,
      deploymentDefault,
    );
    const [defaultAgent, defaultAgentSource]: [AgentName | null, PreferenceValueSource] = adopted.adopt
      ? [adopted.agent, "row"]
      : consoleAgent
        ? [consoleAgent, "legacyFile"]
        : [null, "unset"];

    const perAgent: NonNullable<PreferenceView["perAgent"]> = {};
    const perAgentSource: Partial<Record<AgentName, PreferenceValueSource>> = {};
    let rowShadowed = false;
    for (const agent of agents) {
      const rowChoice = row?.perAgent?.[agent];
      const fileChoice = file[agent];
      const effective = resolved[agent];
      const model = effective?.model ?? null;
      const effort = effective?.effort ?? null;
      perAgentSource[agent] = preferRow && hasChoice(rowChoice)
        ? "row"
        : hasChoice(fileChoice)
          ? "legacyFile"
          : "unset";
      if (!preferRow && hasChoice(rowChoice)) rowShadowed = true;
      if (model !== null || effort !== null) perAgent[agent] = { model, effort };
    }
    if (!preferRow && row?.defaultAgent && row.defaultAgent !== consoleAgent) rowShadowed = true;
    return {
      scopeKind: "system",
      scopeRef: null,
      defaultAgent,
      perAgent: Object.keys(perAgent).length > 0 ? perAgent : null,
      updatedByUserId: row?.updatedByUserId ?? null,
      updatedAt: row?.updatedAt ?? null,
      effectiveSource: { defaultAgent: defaultAgentSource, perAgent: perAgentSource },
      ...preferenceFlags(),
      ...(rowShadowed ? { legacyRowShadowed: true as const } : {}),
    };
  };

  const scopedProviderRoutes = async (target: PreferenceTarget): Promise<Pick<PreferenceView, "providerRoutedAgents">> => {
    const scopeKind = target.scope.scopeKind;
    if (scopeKind !== "project" && scopeKind !== "group") return {};
    if (!deps.resolveScopeCredential) return {};
    const providerRoutedAgents: AgentName[] = [];
    for (const agent of agents) {
      const route = await deps.resolveScopeCredential(agent, {
        targetKind: scopeKind, targetRef: target.scopeRef!,
      }, target.projectPath ?? "");
      if (!route.ok && route.reason === "access_check_unavailable") {
        throw new PreferenceRouteError(503, "暂时无法确认凭证路由，请稍后重试", "access_check_unavailable");
      }
      if (route.ok && (route.method === "copilot" || isCustomProviderMethod(route.method))) {
        providerRoutedAgents.push(agent);
      }
    }
    return { providerRoutedAgents };
  };

  const writeScoped = async (
    request: FastifyRequest,
    user: AuthenticatedGitLabUser,
    target: PreferenceTarget,
  ): Promise<PreferenceView> => {
    const partial = request.method === "PATCH";
    if (partial && !hasWriteScope(user)) {
      throw new PreferenceRouteError(403, "需要 GitLab 写权限才能修改运行偏好", "write_scope_required");
    }
    const update = partial ? parseScopedField(agents, request.body) : parseBody(agents, request.body);
    const routes = await scopedProviderRoutes(target);
    if (partial && routes.providerRoutedAgents?.some(agent => update.perAgent?.[agent]?.model !== undefined)) {
      throw new PreferenceRouteError(400, "此模型由凭证路由指定，请在凭证绑定中修改", "invalid_request");
    }
    const record = await store.upsertRunPreference(target.scope, update, user.id);
    await audit(deps, request, user, target, record);
    return { ...toView(target, record, preferenceFlags()), ...routes };
  };

  /**
   * The system scope writes the legacy files FIRST and the row second, the
   * same order the old `PUT /api/runners/default` uses: under `legacy` the
   * files are what a launch reads, so a database hiccup must not turn a
   * settings change into a failure.
   *
   * The two legacy targets are independent — a deployment may have a provider
   * directory but no default-agent selection — so each is skipped on its own
   * rather than dropping the whole mirror.
   */
  const writeSystem = async (
    request: FastifyRequest,
    user: AuthenticatedGitLabUser | undefined,
  ): Promise<PreferenceView> => {
    const input = deps.providerInput();
    const routeSuppliesOpencodeModel = await deps.systemOpencodeModelMapped?.().catch(() => false) ?? false;
    const previous = routeSuppliesOpencodeModel
      ? await resolveModelSelection(systemSource(), input)
      : undefined;
    const replacement = parseBody(agents, request.body, {
      requireDefaultAgent: true,
      requireOpencodeModel: !routeSuppliesOpencodeModel,
    });
    const opencode = replacement.perAgent.opencode;
    if (routeSuppliesOpencodeModel && opencode && !opencode.model && previous?.opencode?.model) {
      // The provider binding supplies today's model, but a nearer native route
      // or later unbind still needs the last valid native fallback.
      opencode.model = previous.opencode.model;
    }
    const selection = deps.defaultAgentSelection;
    const skipped: NonNullable<PreferenceView["legacyMirrorSkipped"]> = {};
    if (input.providerAuthDir) {
      // One atomic whole-file write: a per-agent loop that failed halfway would
      // leave `models.json` partly replaced while the row still held the old
      // value. An agent absent from the body is a removal, not "leave alone".
      const next: Record<string, { model?: string; effort?: string }> = {};
      for (const agent of agents) {
        const choice = replacement.perAgent[agent];
        if (!choice) continue;
        next[agent] = {
          ...(choice.model ? { model: choice.model } : {}),
          ...(choice.effort ? { effort: choice.effort } : {}),
        };
      }
      await replaceModelSelection(input, next);
    } else {
      skipped.models = true;
    }
    // "No selection object" and "a selection with nowhere to write" are the
    // same situation for this route: the row is then the only landing place,
    // and refusing the whole save would leave such a deployment unable to
    // record ANY system preference — including the models that did just land.
    // A failure while a writable file DOES exist still refuses (`guard`
    // answers 503 `default_agent_unavailable`): there the file a launch reads
    // would disagree with what the console just accepted.
    if (selection && selection.snapshot().writable) {
      if (replacement.defaultAgent === null) await selection.reset();
      else await selection.set(replacement.defaultAgent);
    } else {
      skipped.defaultAgent = true;
    }
    const mirrored = await mirrorSystemPreference(
      { ...systemSource(), logger: request.log },
      replacement,
      user?.id,
    );
    await audit(deps, request, user, systemTarget, replacement);
    const view = await readSystemView();
    return {
      ...view,
      // A failed row write must not report the PREVIOUS row's timestamp as if
      // this save had just landed.
      ...(mirrored ? {} : { updatedAt: null, updatedByUserId: null, preferenceMirrorFailed: true as const }),
      ...(Object.keys(skipped).length > 0 ? { legacyMirrorSkipped: skipped } : {}),
    };
  };

  // Language is independent of the legacy model files and their whole-form replacement.
  const languageSettings = async (request: FastifyRequest, user: AuthenticatedGitLabUser | undefined, target: PreferenceTarget) => {
    const scope: PromptLanguageScope | undefined = target.scope.scopeKind === "project"
      ? { id: target.auditProjectId, pathWithNamespace: target.projectPath! }
      : target.scope.scopeKind === "group" ? { groupPath: target.scopeRef! } : undefined;
    const preview = (request.query as { preview?: unknown }).preview;
    if (request.method === "GET" && preview !== undefined) {
      const choice = languagePreview.safeParse(preview);
      if (!choice.success) throw new PreferenceRouteError(400, "请选择支持的回复语言或继承上级", "invalid_request");
      const admin = !userAuth.enabled || Boolean(user && hasWriteScope(user) && isAgentAuthManager(user.username, config.agentAuthManagerUsers));
      return previewPromptLanguage(store, scope, choice.data === "inherit" ? null : choice.data, admin);
    }
    if (request.method === "PUT") {
      const patch = languagePatch.safeParse(request.body);
      if (!patch.success) throw new PreferenceRouteError(400, "请选择支持的回复语言或清除偏好", "invalid_request");
      if (!scope) await store.updateSystemSettings(patch.data, user?.id);
      else if ("id" in scope) await store.updateProjectSettings(scope.id, patch.data, user?.id);
      else await store.updateGroupSettings(scope.groupPath, patch.data, user?.id);
      await audit(deps, request, user, target, patch.data);
    }
    return readPromptLanguageSettings(store, scope);
  };

  for (const [scopeKind, prefix] of [
    ["project", "/api/preferences/project/:projectId"],
    ["group", "/api/preferences/group/:groupPath"],
  ] as const) {
    fastify.route({
      method: ["GET", "PUT"],
      url: prefix + "/prompt-language",
      handler: async (request, reply) => guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scopeKind);
        return languageSettings(request, user, target);
      }),
    });
    fastify.get(prefix, async (request, reply) =>
      guard(reply, async () => {
        const { target, user } = await resolveTarget(request, scopeKind);
        const routes = await scopedProviderRoutes(target);
        return {
          ...toView(target, await store.getRunPreference(target.scope), preferenceFlags()), ...routes,
          ...(!hasWriteScope(user) ? { readOnly: true } : {}),
        };
      }));
    fastify.route({
      method: ["PUT", "PATCH"],
      url: prefix,
      handler: async (request, reply) => guard(reply, async () => {
        const { user, target } = await resolveTarget(request, scopeKind);
        return writeScoped(request, user, target);
      }),
    });
  }

  fastify.route({
    method: ["GET", "PUT"],
    url: "/api/preferences/system/prompt-language",
    handler: async (request, reply) => guard(reply, () =>
      languageSettings(request, request.method === "PUT" ? requireSystemWrite(request) : requireSystemRead(request), systemTarget)),
  });
  fastify.get("/api/preferences/system", async (request, reply) =>
    guard(reply, async () => {
      requireSystemRead(request);
      return readSystemView();
    }));
  fastify.put("/api/preferences/system", async (request, reply) =>
    guard(reply, async () => writeSystem(request, requireSystemWrite(request))));

  fastify.get("/api/preferences/effective", async (request, reply) =>
    guard(reply, async () => {
      const query = (request.query ?? {}) as { projectId?: string; groupPath?: string };
      const wantsProject = typeof query.projectId === "string" && query.projectId !== "";
      const wantsGroup = typeof query.groupPath === "string" && query.groupPath !== "";
      if (!userAuth.enabled) {
        // Silently dropping the scoped layers would return a confidently wrong
        // effective value, so an unusable parameter is an error instead.
        if (wantsProject || wantsGroup) {
          throw new PreferenceRouteError(400, "该部署未配置 GitLab OAuth，无法解析项目/群组层偏好", "oauth_required_for_scope");
        }
        return resolveEffectiveLocally(deps, readSystemView, {});
      }
      const user = requireUser(request);
      const projectId = wantsProject ? parseProjectId(query.projectId) : undefined;
      const requestedGroup = wantsGroup ? parseGroupPath(query.groupPath) : undefined;
      let groupPath = requestedGroup;
      if (projectId !== undefined) {
        // A deep link may carry a stale or unrelated group after a transfer.
        const parent = groupPathFromProjectPath(await verifiedProjectPath(user, projectId));
        if (requestedGroup && requestedGroup !== parent) {
          throw new PreferenceRouteError(403, "所选群组与项目所属群组不一致", "forbidden");
        }
        groupPath = parent;
      }
      if (groupPath) {
        const level = await userAuth.groupAccessLevel(user, groupPath);
        if (requestedGroup) requireLevel(level);
        else if (level === "unavailable" || level < SCOPE_SETTINGS_ACCESS) groupPath = undefined;
      }
      return resolveEffectiveLocally(deps, readSystemView, {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(groupPath !== undefined ? { groupPath } : {}),
      });
    }));
}

async function guard<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PreferenceRouteError || error instanceof ScopeGateError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof ProviderAuthError) {
      // Same status codes the legacy model route returns for these: a corrupt
      // or unwritable `models.json` is 503, a rejected value 400.
      return reply.code(error.statusCode).send({
        error: error.message,
        code: error.statusCode === 400 ? "invalid_request" : "legacy_file_unavailable",
      });
    }
    if (error instanceof RunPreferenceInputError) {
      return reply.code(400).send({ error: error.message, code: "invalid_request" });
    }
    // A deployment without PROVIDER_AUTH_DIR still constructs a selection (only
    // `writable: false`), so the system write reaches `set()` and throws here.
    // The legacy `PUT /api/runners/default` answers 503 with readable text; a
    // 500 would give the console nothing but "保存失败".
    if (error instanceof DefaultAgentSelectionError) {
      return reply.code(error.statusCode).send({ error: error.message, code: "default_agent_unavailable" });
    }
    throw error;
  }
}

function hasChoice(choice: { model?: string; effort?: string } | undefined): boolean {
  return Boolean(choice?.model || choice?.effort);
}

/**
 * PUT replaces the whole scope. Every agent key is spelled out — absent means
 * "cleared" — because the store merges three-state patches: passing the body
 * through would make deleting a choice impossible.
 */
function parseBody(
  agents: AgentName[],
  raw: unknown,
  options: { requireDefaultAgent?: boolean; requireOpencodeModel?: boolean } = {},
): ReplacementPatch {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new PreferenceRouteError(400, "请求体必须是对象", "invalid_request");
  }
  for (const key of Object.keys(body)) {
    if (key !== "defaultAgent" && key !== "perAgent") {
      throw new PreferenceRouteError(400, `不支持的字段：${key}`, "invalid_request");
    }
  }
  const rawDefault = body.defaultAgent;
  // Only the system scope: clearing it resets the runtime default every new
  // webhook task launches with, which is too heavy a side effect to attach to
  // a form that merely forgot the field.
  if (options.requireDefaultAgent && !("defaultAgent" in body)) {
    throw new PreferenceRouteError(400, "system 作用域必须显式提供 defaultAgent（null 表示恢复部署默认）", "invalid_request");
  }
  if (rawDefault !== undefined && rawDefault !== null && !agents.includes(rawDefault as AgentName)) {
    throw new PreferenceRouteError(400, "defaultAgent 必须是已安装的 Agent 或 null", "invalid_request");
  }
  const rawPerAgent = body.perAgent;
  if (rawPerAgent !== undefined && rawPerAgent !== null
    && (typeof rawPerAgent !== "object" || Array.isArray(rawPerAgent))) {
    throw new PreferenceRouteError(400, "perAgent 必须是对象或 null", "invalid_request");
  }
  const source = (rawPerAgent ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!agents.includes(key as AgentName)) throw new PreferenceRouteError(400, `perAgent.${key} 不是已知 agent`, "invalid_request");
  }
  const perAgent = {} as ReplacementPatch["perAgent"];
  for (const agent of agents) {
    perAgent[agent] = parseChoice(agent, source[agent]);
  }
  const replacement = { defaultAgent: (rawDefault ?? null) as AgentName | null, perAgent };
  assertReplacement(replacement, options.requireOpencodeModel === true);
  return replacement;
}

function parseChoice(
  agent: AgentName,
  raw: unknown,
): { model: string | null; effort: string | null } | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PreferenceRouteError(400, `perAgent.${agent} 必须是对象或 null`, "invalid_request");
  }
  const choice = raw as Record<string, unknown>;
  for (const key of Object.keys(choice)) {
    if (key !== "model" && key !== "effort") {
      throw new PreferenceRouteError(400, `不支持的字段：perAgent.${agent}.${key}`, "invalid_request");
    }
  }
  const field = (key: "model" | "effort"): string | null => {
    const value = choice[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      throw new PreferenceRouteError(400, `perAgent.${agent}.${key} 必须是字符串或 null`, "invalid_request");
    }
    return value.trim() || null;
  };
  return { model: field("model"), effort: field("effort") };
}

/**
 * Validates the whole body before anything is written: the system scope's
 * `setModelSelection` lands one agent at a time, so a rejection halfway
 * through would leave `models.json` partly replaced.
 */
function assertReplacement(replacement: ReplacementPatch, requireOpencodeModel: boolean): void {
  for (const agent of Object.keys(replacement.perAgent).filter(isAgentName)) {
    const choice = replacement.perAgent[agent];
    if (!choice) continue;
    if (requireOpencodeModel && agent === "opencode" && !choice.model) {
      throw new PreferenceRouteError(
        400,
        "perAgent.opencode.model 为必填项，格式为 provider/model",
        "invalid_request",
      );
    }
    try {
      // Exactly the rules the legacy model route enforces, so a value written
      // through this API cannot be one `models.json` would have rejected.
      assertAgentModelChoice(agent, {
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { effort: choice.effort } : {}),
      });
    } catch (error) {
      throw new PreferenceRouteError(
        400,
        `perAgent.${agent}: ${error instanceof Error ? error.message : String(error)}`,
        "invalid_request",
      );
    }
  }
}

// Validate as for PUT, then project just the requested leaf. In the store an
// absent field preserves its current value, while null restores inheritance.
function parseScopedField(agents: AgentName[], raw: unknown): RunPreferencePatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PreferenceRouteError(400, "请求体必须是对象", "invalid_request");
  }
  const { agent, field, value } = raw as Record<string, unknown>;
  if (value === undefined || Object.keys(raw).some(key => !["field", "agent", "value"].includes(key))) {
    throw new PreferenceRouteError(400, "一次只能修改一项，null 表示沿用父级", "invalid_request");
  }
  if (field === "defaultAgent" && agent === undefined) {
    return { defaultAgent: parseBody(agents, { defaultAgent: value }).defaultAgent };
  }
  if (isAgentName(agent) && (field === "model" || field === "effort")) {
    const choice = parseBody(agents, { perAgent: { [agent]: { [field]: value } } }).perAgent[agent];
    return { perAgent: { [agent]: { [field]: choice?.[field] ?? null } } };
  }
  throw new PreferenceRouteError(400, "未知的运行偏好字段", "invalid_request");
}

function toView(
  target: PreferenceTarget,
  record: RunPreferenceRecord | undefined,
  flags: PreferenceFlags,
): PreferenceView {
  const perAgent: NonNullable<PreferenceView["perAgent"]> = {};
  for (const [agent, choice] of Object.entries(record?.perAgent ?? {}) as [AgentName, { model?: string; effort?: string }][]) {
    perAgent[agent] = { model: choice.model ?? null, effort: choice.effort ?? null };
  }
  return {
    scopeKind: target.scope.scopeKind,
    scopeRef: target.scopeRef,
    ...(target.projectPath ? { projectPath: target.projectPath } : {}),
    defaultAgent: record?.defaultAgent ?? null,
    perAgent: Object.keys(perAgent).length > 0 ? perAgent : null,
    updatedByUserId: record?.updatedByUserId ?? null,
    updatedAt: record?.updatedAt ?? null,
    ...flags,
  };
}

async function audit(
  deps: PreferenceRoutesDeps,
  request: FastifyRequest,
  user: AuthenticatedGitLabUser | undefined,
  target: PreferenceTarget,
  replacement: RunPreferencePatch & { promptLanguage?: PromptLanguage | null },
): Promise<void> {
  // AuditEvent has no detail column, so the scope and the new values are packed
  // into `result`, same as the credential binding routes.
  const scope = target.scopeRef === null ? "system" : `${target.scope.scopeKind}:${target.scopeRef}`;
  const models = configuredAgents(deps.config)
    .map((agent) => {
      const choice = replacement.perAgent?.[agent];
      return choice ? `${agent}=${choice.model ?? "-"}/${choice.effort ?? "-"}` : undefined;
    })
    .filter((entry): entry is string => entry !== undefined)
    .join(",");
  await deps.store.createAuditEvent({
    // A deployment without OAuth has no actor but is exactly the one where
    // anybody can change this, so the event is still written.
    ...(user ? { actor: actorIdentityFromOAuth(user, deps.config.gitlabUrl) } : {}),
    action: "preference_update",
    source: "console",
    result: replacement.promptLanguage !== undefined
      ? `${scope}:promptLanguage=${replacement.promptLanguage ?? "inherit"}`
      : `${scope}:agent=${replacement.defaultAgent ?? "-"}:models=${models || "-"}`,
    projectId: target.auditProjectId,
  }).catch(() => undefined);
  request.log.info({ scope, defaultAgent: replacement.defaultAgent }, "Run preference updated");
}

// P1b-2 合入后替换为 resolveRunPreference()：本函数是过渡实现，刻意不导出，
// 以免形成第二个「解析语义」事实来源。
async function resolveEffectiveLocally(
  deps: PreferenceRoutesDeps,
  readSystemView: () => Promise<PreferenceView>,
  input: { projectId?: string; groupPath?: string },
): Promise<EffectivePreferenceView> {
  const chain: Array<{ scopeKind: RunPreferenceScopeKind; scopeRef: string | null }> = [];
  // Under `legacy` a launch reads the system files alone, so folding
  // the scoped rows in here would answer with a value no task will ever get —
  // and the console would render 「生效：x（项目）」 next to its own 「此配置暂不
  // 生效」 warning. The rows stay saved and readable through their own GET.
  const system = await readSystemView();
  const layered = system.layeredPreferenceEffective;
  if (layered) {
    if (input.projectId !== undefined) chain.push({ scopeKind: "project", scopeRef: input.projectId });
    for (const path of groupChain(input.groupPath)) chain.push({ scopeKind: "group", scopeRef: path });
  }
  chain.push({ scopeKind: "system", scopeRef: null });

  const scoped = chain.filter((layer) => layer.scopeKind !== "system");
  const rows = scoped.length > 0
    ? await deps.store.listRunPreferences(scoped.map((layer) => ({
      scopeKind: layer.scopeKind,
      ...(layer.scopeRef !== null ? { scopeRef: layer.scopeRef } : {}),
    })))
    : ([] as RunPreferenceRecord[]);
  const byKey = new Map(rows.map((row) => [`${row.scopeKind}:${row.scopeRef ?? ""}`, row]));

  const layers: Array<{
    source: PreferenceSource;
    defaultAgent: AgentName | null;
    perAgent: Partial<Record<AgentName, { model: string | null; effort: string | null }>>;
  }> = [];
  for (const layer of chain) {
    if (layer.scopeKind === "system") {
      layers.push({
        source: { scopeKind: "system", scopeRef: null },
        defaultAgent: system.defaultAgent,
        perAgent: system.perAgent ?? {},
      });
      continue;
    }
    const row = byKey.get(`${layer.scopeKind}:${layer.scopeRef ?? ""}`);
    const perAgent: Partial<Record<AgentName, { model: string | null; effort: string | null }>> = {};
    for (const [agent, choice] of Object.entries(row?.perAgent ?? {}) as [AgentName, { model?: string; effort?: string }][]) {
      perAgent[agent] = { model: choice.model ?? null, effort: choice.effort ?? null };
    }
    layers.push({
      source: { scopeKind: layer.scopeKind, scopeRef: layer.scopeRef },
      defaultAgent: row?.defaultAgent ?? null,
      perAgent,
    });
  }

  const fallback: PreferenceSource = { scopeKind: "default", scopeRef: null };
  const defaultAgentHit = layers.find((layer) => layer.defaultAgent !== null);
  const perAgent: EffectivePreferenceView["perAgent"] = {};
  for (const agent of configuredAgents(deps.config)) {
    const field = (key: "model" | "effort") => {
      const hit = layers.find((layer) => layer.perAgent[agent]?.[key] != null);
      return hit
        ? { value: hit.perAgent[agent]![key], source: hit.source }
        : { value: null, source: fallback };
    };
    const model = field("model");
    const effort = field("effort");
    if (model.value !== null || effort.value !== null) perAgent[agent] = { model, effort };
  }
  return {
    defaultAgent: defaultAgentHit
      ? { value: defaultAgentHit.defaultAgent, source: defaultAgentHit.source }
      : { value: deps.config.defaultAgent, source: fallback },
    perAgent,
    chain,
    // Carried from the system view rather than recomputed: one derivation of
    // the precedence rule per process.
    layeredPreferenceEffective: system.layeredPreferenceEffective,
    ...(system.preferenceMirrorDegraded ? { preferenceMirrorDegraded: true as const } : {}),
    ...(layered && input.projectId !== undefined && input.groupPath === undefined
      ? { groupPathMissing: true as const }
      : {}),
  };
}

/** `a/b/c` → `a/b/c`, `a/b`, `a`: nearest group first, like GitLab inheritance. */
function groupChain(groupPath: string | undefined): string[] {
  if (!groupPath) return [];
  const segments = groupPath.split("/");
  return segments.map((_, index) => segments.slice(0, segments.length - index).join("/"));
}
