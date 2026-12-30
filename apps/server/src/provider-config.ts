import { readFile } from "node:fs/promises";
import path from "node:path";
import { modelInjection, type AgentCommandConfig } from "@ci-agent/runner";

import { ProviderAuthError, isProviderConfigurableAgent, type CopilotCatalogModel, type ProviderConfigurableAgent, type ProviderName } from "./provider-auth.ts";
import {
  PROXY_TOKEN_CONTAINER_PATH,
  PROXY_TOKEN_ENV_NAME_ENV,
  PROXY_TOKEN_FILE_ENV,
  proxyTokenDeliveryFor,
  type ProxyTokenDelivery,
} from "./proxy-token-file.ts";
import { serializeFileWrites, writeJsonFileAtomic } from "./file-write-queue.ts";
import { preferenceWarnLogger, resolveModelSelection, systemRowPreferred, type SystemPreferenceSource } from "./run-preference.ts";
import {
  groupPathFromProjectPath,
  resolveRunPreference,
  type PreferenceFieldSource,
  type PreferenceResolverStore,
  type PreferenceScope,
  type ResolvedRunPreference,
} from "./preference-resolver.ts";
import type { AgentName, ProviderDegradedReason, TaskAuthCredentialSource, TaskAuthSource, TaskPreferenceField, TaskPreferenceSource, TaskRunPreference } from "@ci-agent/shared";
import type { CredentialAttribution } from "./credential-attribution.ts";
import { CREDENTIAL_SCOPE_RETRY_COUNT_KEY } from "./credential-scope.ts";
import type { CredentialMethod } from "./store.ts";
import type { AppConfig } from "./config.ts";
import { isAgentName } from "./default-agent.ts";
import {
  CUSTOM_PROVIDER_METHODS,
  claudeAnthropicBaseUrl,
  customProviderSupportsRunner,
  isCustomProviderMethod,
  type CustomProviderMethod,
  type CustomProviderSecret,
} from "./custom-provider.ts";
import { getGateway, registerGateway, type GatewayProfile } from "./gateway-launch-registry.ts";
import { codexApiKeyGatewayOverrides, codexChatGptOAuthGatewayOverrides } from "./agents/codex/gateway-options.ts";

export { codexApiKeyGatewayOverrides } from "./agents/codex/gateway-options.ts";

/**
 * Provider credentials stay on the server. Each CLI receives its routing at
 * launch without changes to shared configuration directories.
 *
 * - Claude Code: env vars only (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`
 *   + model pins). Env takes precedence over settings.json, so the mounted
 *   dir is untouched and concurrent tasks with different selections cannot
 *   interfere.
 * - Codex: `-c key=value` command-line overrides and the `OPENAI_API_KEY` environment variable for
 *   auth. config.toml / auth.json are never modified.
 *
 * Only the SELECTION (which agent routes where) is persisted — a plain JSON
 * flag file in providerAuthDir. The secrets behind it live in provider-auth.ts
 * and are exchanged per-request by the proxy.
 */

const SELECTION_FILE = "providers.json";

export type ProviderSelection = Record<ProviderConfigurableAgent, ProviderName>;

const DEFAULT_SELECTION: ProviderSelection = { codex: "default", claude: "default" };

const CODEX_PROVIDER_ID = "ci_agent_copilot";

/**
 * Codex uses the Copilot catalog's model ids. Keep the default and the
 * configured binding explicit when selecting the Responses endpoint.
 */
const CODEX_COPILOT_DEFAULT_MODEL = "gpt-5";

/**
 * Copilot's catalog wants dot-form Claude ids (`claude-sonnet-4.5`), while the
 * CLI's built-in defaults are dash-form; pinning dot-form ids here sidesteps
 * model ID rewriting in the proxy.
 *
 * Every id here MUST exist in Copilot's `vscode-chat` catalog: an id the
 * integrator does not serve makes the upstream reject every call with a 400
 * that names the catalog, and the task only fails once the runner is up.
 */
const CLAUDE_COPILOT_MODELS = {
  ANTHROPIC_MODEL: "claude-sonnet-4.5",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4.5",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4.5",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4.5",
} as const;

/**
 * The pinned model ids a copilot-routed launch uses when nothing is overridden
 * (D5's built-in suggestion). Exported so the auth-sources API reports the SAME
 * constants the injection below writes — a second hand-kept list in the UI
 * would drift silently.
 */
export function copilotModelsForAgent(agent: ProviderConfigurableAgent): string[] {
  return agent === "codex"
    ? [CODEX_COPILOT_DEFAULT_MODEL]
    : [...new Set(Object.values(CLAUDE_COPILOT_MODELS))];
}

/**
 * One configurable pin of a copilot-routed launch. `key` is the literal env var
 * (Claude) or codex config key the injection writes, so the console and the
 * launch path cannot disagree about what an override means.
 */
export interface CopilotModelSlot {
  key: string;
  label: string;
}

export const COPILOT_MODEL_SLOTS: Record<ProviderConfigurableAgent, readonly CopilotModelSlot[]> = {
  claude: [
    { key: "ANTHROPIC_MODEL", label: "主模型" },
    { key: "ANTHROPIC_DEFAULT_HAIKU_MODEL", label: "Haiku 档" },
    { key: "ANTHROPIC_DEFAULT_SONNET_MODEL", label: "Sonnet 档" },
    { key: "ANTHROPIC_DEFAULT_OPUS_MODEL", label: "Opus 档" },
  ],
  codex: [{ key: "model", label: "模型" }],
};

/** Suggested id per slot — the constants above, indexed by slot key. */
export function copilotSlotDefault(agent: ProviderConfigurableAgent, key: string): string | undefined {
  if (agent === "codex") return key === "model" ? CODEX_COPILOT_DEFAULT_MODEL : undefined;
  return (CLAUDE_COPILOT_MODELS as Record<string, string>)[key];
}

/** Per-slot overrides, partial: an absent slot means the built-in default. */
export type CopilotModelOverrides = Partial<Record<ProviderConfigurableAgent, Record<string, string>>>;

const COPILOT_MODELS_FILE = "copilot-models.json";

const MAX_MODEL_ID_LENGTH = 128;

function assertModelId(value: string): void {
  if (value.length > MAX_MODEL_ID_LENGTH || /[\s"'\\]/.test(value) || [...value].some((c) => c.charCodeAt(0) < 0x20)) {
    throw new ProviderAuthError(400, "model must be a single identifier without spaces or quotes");
  }
}

/**
 * Stored copilot model overrides. Same error discipline as the native model
 * selection: a missing file is the genuine default, anything else means the
 * operator DID configure a mapping we cannot read, and silently launching on
 * the built-in ids would be a silent model switch.
 */
export async function getCopilotModelSelection(
  input: Pick<ProviderConfigInput, "providerAuthDir">,
): Promise<CopilotModelOverrides> {
  if (!input.providerAuthDir) return {};
  let raw: string;
  try {
    raw = await readFile(path.join(input.providerAuthDir, COPILOT_MODELS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ProviderAuthError(
      503,
      `Copilot model mapping is unreadable (${(error as NodeJS.ErrnoException).code ?? "unknown"}): ${COPILOT_MODELS_FILE}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderAuthError(503, `Copilot model mapping file is corrupt: ${COPILOT_MODELS_FILE}`);
  }
  const overrides: CopilotModelOverrides = {};
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const agent of ["codex", "claude"] as const) {
      const entry = (parsed as Record<string, unknown>)[agent];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const slots: Record<string, string> = {};
      for (const slot of COPILOT_MODEL_SLOTS[agent]) {
        const value = (entry as Record<string, unknown>)[slot.key];
        if (typeof value === "string" && value.trim()) slots[slot.key] = value.trim();
      }
      if (Object.keys(slots).length > 0) overrides[agent] = slots;
    }
  }
  return overrides;
}

export function applyCopilotModelPatch(
  agent: ProviderConfigurableAgent,
  current: Record<string, string>,
  models: Record<string, unknown> | null,
): Record<string, string> {
  if (models === null) return {};
  const known = new Set(COPILOT_MODEL_SLOTS[agent].map(slot => slot.key));
  const next = { ...current };
  for (const [key, value] of Object.entries(models)) {
    if (!known.has(key)) throw new ProviderAuthError(400, `Unknown model slot for ${agent}: ${key}`);
    if (value !== null && typeof value !== "string") throw new ProviderAuthError(400, "model must be a string or null");
    const trimmed = value?.trim();
    if (trimmed) {
      assertModelId(trimmed);
      next[key] = trimmed;
    } else {
      delete next[key];
    }
  }
  return next;
}

/** Apply the model patch to the legacy file for callers that still use it. */
export async function setCopilotModelSelection(
  input: Pick<ProviderConfigInput, "providerAuthDir">,
  agent: ProviderConfigurableAgent,
  models: Record<string, string | null> | null,
): Promise<CopilotModelOverrides> {
  if (!input.providerAuthDir) {
    throw new ProviderAuthError(503, "Provider credential directory is not configured on this deployment");
  }
  const file = path.join(input.providerAuthDir, COPILOT_MODELS_FILE);
  return serializeFileWrites(file, async () => {
    const current = await getCopilotModelSelection(input);
    const slots = applyCopilotModelPatch(agent, current[agent] ?? {}, models);
    if (Object.keys(slots).length > 0) current[agent] = slots;
    else delete current[agent];
    await writeJsonFileAtomic(file, `${JSON.stringify(current, null, 2)}\n`);
    return current;
  });
}

/** The slot view the console renders: label, suggestion, and stored override. */
export function copilotModelSlotsForAgent(
  agent: ProviderConfigurableAgent,
  overrides: CopilotModelOverrides,
): Array<{ key: string; label: string; defaultModel: string; model?: string }> {
  const stored = overrides[agent] ?? {};
  return COPILOT_MODEL_SLOTS[agent].map((slot) => ({
    key: slot.key,
    label: slot.label,
    defaultModel: copilotSlotDefault(agent, slot.key)!,
    ...(stored[slot.key] ? { model: stored[slot.key]! } : {}),
  }));
}

/** Effective (override-over-default) ids, deduped, primary slot first. */
export function copilotEffectiveModels(
  agent: ProviderConfigurableAgent,
  overrides: CopilotModelOverrides,
): string[] {
  return [...new Set(copilotModelSlotsForAgent(agent, overrides).map((slot) => slot.model ?? slot.defaultModel))];
}

/** The model an agent's copilot route reports as its primary (built-in default). */
export function copilotPrimaryModel(agent: ProviderConfigurableAgent): string {
  return copilotModelsForAgent(agent)[0]!;
}

export interface ProviderConfigInput {
  providerAuthDir?: string;
  /** Base URL runners use to reach this server's proxy. */
  proxyBaseUrl: string;
  proxyToken?: string;
  /** P3-2 签发的每任务令牌，存在时覆盖部署级静态 `proxyToken`。 */
  taskProxyToken?: string;
  /**
   * 「调用方允许的交付上限」（`deliveryCapability` 的输出，provider 无关）。
   * copilot 分支内部再与 provider / 令牌是否到手合取，所以 native 路由不受影响。
   * 默认 `"env"`。
   */
  proxyTokenDeliveryCapability?: ProxyTokenDelivery;
  /**
   * 本次任务**确实会拿到**每任务令牌（已确认本次盖印了 copilot 凭证且部署装了签发
   * 服务）。不是「部署具备签发能力」——那是能力，不是事实。只影响下面两处降级判定，
   * legacy 恒 false。
   */
  taskProxyTokenExpected?: boolean;
  /**
   * Proves the stored GitHub token can still be exchanged for a Copilot
   * bearer. Injected rather than imported so launch resolution stays a pure
   * config concern (and so tests can stub it) — see
   * `resolveProviderForLaunch` for why file presence alone is not enough.
   */
  checkCopilotBearer?: () => Promise<CopilotBearerCheck>;
  /**
   * Copilot's model catalog, for the launch preflight. Resolving to
   * `undefined` means the catalog is UNKNOWN (GitHub outage, no manager
   * handy) — validation is skipped then, because refusing to launch on a
   * missing catalog would turn a GitHub hiccup into a failed task.
   * An empty array is a successful read with no usable models, and rejects
   * the launch. It must never be converted into the unknown state.
   */
  copilotCatalog?: () => Promise<CopilotCatalogModel[] | undefined>;
  /**
   * Where to read the system-scoped run preference from, when this deployment
   * has one. Absent means "files only", which is what every existing caller
   * (and every test that builds this input by hand) keeps doing.
   */
  systemPreference?: SystemPreferenceSource;
  /** Resolves one encrypted custom-provider credential only for a selected launch. */
  loadCustomProvider?: (credentialId: string) => Promise<{ method: CustomProviderMethod; secret: CustomProviderSecret }>;
}

/**
 * `checkCopilotBearer` is optional so that callers with no manager handy
 * (tests, the console's read-only paths) keep the previous file-presence
 * behaviour; launch paths pass one so a revoked token degrades instead of
 * producing a runner that 503s.
 */
export function legacyCopilotProxyToken(config: Pick<AppConfig, "providerProxyLegacyToken" | "providerProxyToken">): string | undefined {
  return config.providerProxyLegacyToken === false ? undefined : config.providerProxyToken;
}

export function providerConfigInput(
  config: AppConfig,
  checkCopilotBearer?: () => Promise<CopilotBearerCheck>,
  copilotCatalog?: () => Promise<CopilotCatalogModel[] | undefined>,
  systemPreference?: SystemPreferenceSource,
): ProviderConfigInput {
  return {
    providerAuthDir: config.providerAuthDir,
    proxyBaseUrl: runnerCallbackBaseUrl(config),
    // #82 P3-5: with the transitional switch off, launches must not carry the
    // static token either — `resolveProviderForLaunch` then degrades to the
    // native route with `proxy_token_unavailable` instead of producing runners
    // that 401 on every inference call.
    proxyToken: legacyCopilotProxyToken(config),
    ...(checkCopilotBearer ? { checkCopilotBearer } : {}),
    ...(copilotCatalog ? { copilotCatalog } : {}),
    ...(systemPreference ? { systemPreference } : {}),
  };
}

/**
 * `PROVIDER_PROXY_BASE_URL`, else `PUBLIC_BASE_URL`: the deployment's callback address. Used by Docker tasks and their
 * Sessions and provider checks.
 */
export function runnerCallbackBaseUrl(config: Pick<AppConfig, "publicBaseUrl">): string {
  return (process.env.PROVIDER_PROXY_BASE_URL?.trim() || config.publicBaseUrl).replace(/\/$/, "");
}

export async function getProviderSelection(
  input: Pick<ProviderConfigInput, "providerAuthDir">,
): Promise<ProviderSelection> {
  if (!input.providerAuthDir) {
    return { ...DEFAULT_SELECTION };
  }
  let raw: string;
  try {
    raw = await readFile(path.join(input.providerAuthDir, SELECTION_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // Never configured — the genuine default.
      return { ...DEFAULT_SELECTION };
    }
    // EACCES / EIO / anything else: the operator DID configure a selection and
    // we cannot read it. Silently billing the native accounts would be a
    // silent source switch (a previous review review) — fail the launch loudly instead.
    throw new ProviderAuthError(
      503,
      `Provider selection is unreadable (${(error as NodeJS.ErrnoException).code ?? "unknown"}): ${SELECTION_FILE}`,
    );
  }
  let parsed: Partial<ProviderSelection>;
  try {
    parsed = JSON.parse(raw) as Partial<ProviderSelection>;
  } catch {
    // A corrupt file is equally not evidence the operator chose "default".
    throw new ProviderAuthError(503, `Provider selection file is corrupt: ${SELECTION_FILE}`);
  }
  return {
    codex: parsed.codex === "copilot" ? "copilot" : "default",
    claude: parsed.claude === "copilot" ? "copilot" : "default",
  };
}

/** Route for any auth-configurable agent; agents outside the copilot set are always default. */
export function providerFor(selection: ProviderSelection, agent: string): ProviderName {
  return isProviderConfigurableAgent(agent) ? selection[agent] : "default";
}

export type CopilotResponsesPath = "/responses" | "/v1/responses";

/**
 * What a runner launch must carry for `agent` under the current selection.
 * Resolved fresh per task/session start, so a console switch applies to the
 * very next launch without touching running containers.
 */
export interface ProviderInjection {
  env: Record<string, string>;
  /** `-c key=value` pairs appended to the codex CLI invocation. */
  codexConfigOverrides: string[];
  /** Extra flags for claude/opencode (`--model …`); empty for codex. */
  extraArgs: string[];
  /**
   * 本次 copilot 路由用哪个 env 名承载令牌（claude→ANTHROPIC_AUTH_TOKEN，
   * codex→OPENAI_API_KEY）。native 路由为 undefined。文件交付下 `env` 里没有它，
   * 但调用方需要它来做 retained 的 `-e` 与写文件失败后的回退。
   */
  proxyTokenEnvKey?: string;
  copilotResponsesPath?: CopilotResponsesPath;
}

export function providerCommandConfig(injection: Pick<ProviderInjection, "codexConfigOverrides">): AgentCommandConfig | undefined {
  if (injection.codexConfigOverrides.length) return { agent: "codex", overrides: injection.codexConfigOverrides };
}

/**
 * Per-launch provider request — the seam for "this task/runner wants a
 * specific auth" (planned: derived from a task label, MR command flag, or
 * project config; the exact channel is undecided). Callers that have no
 * per-launch signal pass nothing and get the console's global selection.
 * When a request names a provider that is unavailable (e.g. copilot without
 * a connected account), injection falls back to the agent's native
 * credentials rather than launching a runner that 503s on every call.
 */
export interface ProviderLaunchRequest {
  agent?: AgentName;
  model?: string;
  effort?: string;
  credentialId?: string;
  /** @deprecated Legacy payload compatibility only, removed by P3-4. New sites never write it. */
  provider?: ProviderName;
}

export type { ProviderDegradedReason };

/**
 * The outcome of launch resolution. `requested` is only set when a copilot
 * route was asked for, so `requested && provider === "default"` is exactly the
 * degraded case D4 must record on the task.
 */
export interface ResolvedLaunchProvider {
  provider: ProviderName;
  gateway?: TaskAuthSource["gateway"];
  requested?: Exclude<ProviderName, "custom">;
  degradedReason?: ProviderDegradedReason;
}

export const PROVIDER_DEGRADED_REASON_TEXT: Record<ProviderDegradedReason, string> = {
  copilot_not_connected: "未连接",
  proxy_token_unavailable: "代理令牌不可用",
  copilot_token_invalid: "GitHub 令牌失效",
  copilot_unreachable: "GitHub 暂时不可达，本次已回退原生凭证",
};

/**
 * Launch-time bearer probe verdict. `unreachable` covers rate limits, 5xx and
 * network failures — the token is not known to be bad, and the reason shown to
 * the user must say so instead of claiming a revocation.
 */
export type CopilotBearerCheck = "ok" | "invalid" | "unreachable";

/** The provider a launch will actually use: explicit request > global selection. */
export async function resolveProviderForLaunch(
  input: ProviderConfigInput,
  agent: string,
  request?: ProviderLaunchRequest,
): Promise<ResolvedLaunchProvider> {
  if (agent !== "codex" && agent !== "claude") {
    return { provider: "default" };
  }
  const requested = request?.provider ?? (await getProviderSelection(input))[agent];
  if (requested !== "copilot") {
    return { provider: "default" };
  }
  // A copilot route that cannot work must degrade rather than launch a runner
  // that 503s on every inference call — but the task record has to say so, or
  // the run silently bills the wrong upstream.
  // 每任务令牌（P3-3）让「部署没有静态令牌」不再必然意味着无法路由 copilot；
  // 但 taskProxyTokenExpected 在 enforce 下也不恒真（本次无 copilot 凭证、或调用方
  // 未接线时为假），所以这条兜底降级仍然保留。
  if (!input.proxyToken && !input.taskProxyTokenExpected) {
    return { provider: "default", requested: "copilot", degradedReason: "proxy_token_unavailable" };
  }
  if (!(await copilotCredentialExists(input.providerAuthDir))) {
    return { provider: "default", requested: "copilot", degradedReason: "copilot_not_connected" };
  }
  // Presence of the credential FILE is not proof it still works: a GitHub
  // token revoked in the account settings leaves the file untouched, and the
  // runner would then 503 on every inference call with nothing recorded to
  // explain it. The exchange is cheap when a bearer is already cached.
  if (input.checkCopilotBearer) {
    const check = await input.checkCopilotBearer();
    if (check === "invalid") {
      return { provider: "default", requested: "copilot", degradedReason: "copilot_token_invalid" };
    }
    if (check === "unreachable") {
      // Degrading (rather than failing the launch) keeps the task running;
      // the distinct reason keeps the record honest about billing source.
      return { provider: "default", requested: "copilot", degradedReason: "copilot_unreachable" };
    }
  }
  return { provider: "copilot", requested: "copilot" };
}

/**
 * Presence of the GitHub credential file — the same on-disk fact
 * `CopilotAuthManager.load()` reads. Checked directly here so launch
 * resolution stays a pure config concern instead of threading the manager
 * through every launch path (worker exec, WebTTY, OAuth session).
 */
async function copilotCredentialExists(dir: string | undefined): Promise<boolean> {
  if (!dir) {
    return false;
  }
  try {
    const raw = await readFile(path.join(dir, "github-copilot.json"), "utf8");
    const parsed = JSON.parse(raw) as { githubToken?: unknown };
    return typeof parsed.githubToken === "string" && Boolean(parsed.githubToken);
  } catch {
    return false;
  }
}

/**
 * Extracts a per-task provider request from the task's stored payload.
 *
 * This is the trigger's INTENT snapshot: only what the trigger explicitly
 * asked for is written here (buildProviderRequest in task-launch-request.ts),
 * never a resolved default. Fields are validated one by one — an invalid
 * field is dropped and the rest survives, because a typo in one flag must not
 * silently discard a valid `--agent`.
 *
 * `provider` is the pre-existing legacy channel and stays readable for tasks
 * created before this rollout. `providerLaunchForAgent` /
 * `resolveProviderForLaunch` read ONLY `provider`, so the new fields are
 * invisible to injection — that is what keeps legacy mode byte-identical.
 */
export function providerRequestFromTask(task: { payload: unknown }): ProviderLaunchRequest | undefined {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const request = (payload as { providerRequest?: unknown }).providerRequest;
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return undefined;
  }
  const record = request as Record<string, unknown>;
  const result: ProviderLaunchRequest = {};
  const agent = record["agent"];
  if (typeof agent === "string" && isAgentName(agent)) {
    result.agent = agent;
  }
  for (const key of ["model", "effort", "credentialId"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") {
      result[key] = value.trim();
    }
  }
  const provider = record["provider"];
  if (provider === "copilot" || provider === "default") {
    result.provider = provider;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * The layered run preference (#82 P1b-2) a single launch should resolve.
 *
 * Carrying the store here rather than on `SystemPreferenceSource` keeps the
 * latter's contract (shared with `auth-sources.ts` and boot) untouched, and
 * makes "resolve or not" a compile-time fact: no store, no resolution.
 */
export interface LaunchPreferenceContext {
  /** Absent means this launch does not resolve layered preferences at all. */
  store?: PreferenceResolverStore;
  scope?: PreferenceScope;
  /**
   * A model the task itself pins (project-profile-design §2.2.2: the harvest's
   * `modelOverride`). On a native route it wins over every preference layer
   * and the deployment default, whatever the scope mode; Copilot and custom
   * routes keep the model their binding maps.
   */
  explicitModel?: string;
  // Deliberately no `agent`: the explicit layer's agent is derived from
  // `providerLaunchForAgent`'s second argument, so a context claiming one
  // agent while the injection targets another is not expressible.
}

/**
 * The preference context for a task launch. Shared by the worker and the
 * session manager so the scope chain is assembled in exactly one place.
 */
export function launchPreferenceFromTask(
  store: PreferenceResolverStore,
  task: {
    project: { id: number; pathWithNamespace: string };
    trigger?: string;
    payload?: unknown;
  },
): LaunchPreferenceContext {
  const groupPath = groupPathFromProjectPath(task.project.pathWithNamespace);
  // Only the harvest pins its model through the payload (its `modelOverride`);
  // other triggers' `providerRequest.model` keeps its existing meaning.
  const explicitModel = task.trigger === "PROFILE_HARVEST" ? providerRequestFromTask({ payload: task.payload })?.model : undefined;
  return {
    store,
    scope: {
      projectId: String(task.project.id),
      ...(groupPath !== undefined ? { groupPath } : {}),
    },
    ...(explicitModel ? { explicitModel } : {}),
  };
}

export async function providerInjectionForAgent(
  input: ProviderConfigInput,
  agent: string,
  request?: ProviderLaunchRequest,
  preference?: LaunchPreferenceContext,
): Promise<ProviderInjection> {
  return (await providerLaunchForAgent(input, agent, request, preference)).injection;
}

/**
 * Injection plus the resolution that produced it, for callers that record it.
 * `model` is the model this launch REQUESTED — the copilot mapping's primary
 * id, or the console-chosen native default — recorded on the task so the
 * detail view reports what was asked for instead of re-deriving it from
 * settings the operator may have changed since.
 */
export interface ProviderLaunchResult {
  resolved: ResolvedLaunchProvider;
  injection: ProviderInjection;
  /** Plaintext values injected only for this launch and required by task/session redactors. */
  redactSecrets?: readonly string[];
  model?: string;
  /**
   * The full resolution, for the detail view. Absent when
   * the resolver was not run or threw. `agentSource` is overwritten to
   * `deployment`: the explicit agent above is this wiring's own doing, not a
   * layer the operator configured.
   */
  preference?: ResolvedRunPreference;
  /** The resolver ran and did not throw. Equivalent to `preference !== undefined`. */
  preferenceResolved: boolean;
  /**
   * Whether the injected model/effort actually CAME from the layered
   * resolution. False means they came from `models.json` / the system row, so
   * the per-field sources describe a layer that did not win — a consumer must
   * not render them.
   */
  preferenceEffective: boolean;
  /** One reason `preferenceResolved` is false: the resolver threw and this launch fell back. */
  preferenceDegraded?: boolean;
}

/**
 * enforce 下本次启动已解析出的凭证事实。method 是路由的唯一依据。
 * 与 credential-gate 的 CredentialAttributionWithMethod 保持结构子集关系。
 */
export interface ResolvedCredentialRoute {
  credentialId: string;
  method: CredentialMethod;
  /** 容器里真正跑的 agent（= task.agent）。 */
  agent: AgentName;
  /** Per-binding slot overrides; absent uses the same suggested defaults as the binding UI. */
  modelMapping?: Record<string, string>;
}

/**
 * 解析出的凭证无法路由给这个 agent，最典型的是「system 绑了一条 copilot 行 +
 * 一个不兼容的 runner」——正常绑定与 legacy 通配行都会在解析层过滤，
 * 但启动边界仍校验历史脏数据或绕过解析器的调用方。不降级：enforce 的承诺是
 * 「不可用即拒绝」，静默改路由正是本任务要消灭的东西。
 *
 * `message` 带凭证 id（只进 addLog 与审计），`userMessage` 才允许进 errorMessage
 * 与 GitLab 备注——口径与 MissingCredentialInjectionError 一致。
 */
export class UnroutableCredentialError extends Error {
  readonly credentialId: string;
  readonly method: CredentialMethod;
  readonly userMessage: string;

  constructor(credentialId: string, method: CredentialMethod, agent: string) {
    super(`凭证 ${credentialId}（method=${method}）无法路由给 agent ${agent}`);
    this.name = "UnroutableCredentialError";
    this.credentialId = credentialId;
    this.method = method;
    this.userMessage = `${agent} 无法使用经 Copilot 代理的凭证：请为 ${agent} 绑定原生凭证后重新触发`;
  }
}

/**
 * copilot 路由本身不可用（代理令牌未配置）。`message` 含部署配置项名字，
 * 与上面同理只进 addLog；对外只给 `userMessage`。
 */
export class CopilotRouteUnavailableError extends Error {
  readonly userMessage: string;

  constructor(message: string, agent: string) {
    super(message);
    this.name = "CopilotRouteUnavailableError";
    this.userMessage = `${agent} 的 Copilot 路由当前不可用：请联系管理员检查代理配置后重新触发`;
  }
}

/**
 * enforce 专用：路由只看 `resolved.method`，不读 `providers.json`，不产出
 * `requested` / `degradedReason`。返回类型与 providerLaunchForAgent 逐字相同，
 * 调用点只需换函数名。凭证行本身就是「已连接」的证据，legacy 的文件门
 * （copilotCredentialExists）在这条路径上整体退役。
 */
export async function providerLaunchForResolved(
  input: ProviderConfigInput,
  resolved: ResolvedCredentialRoute,
  preference?: LaunchPreferenceContext,
): Promise<ProviderLaunchResult> {
  const agent = resolved.agent;
  if (isCustomProviderMethod(resolved.method)) {
    if (!customProviderSupportsRunner(resolved.method, agent)) {
      throw new UnroutableCredentialError(resolved.credentialId, resolved.method, agent);
    }
    return launchFor(input, agent, { provider: "custom" }, preference, resolved.modelMapping, resolved.credentialId);
  }
  if (resolved.method !== "copilot") {
    // Gemini API model IDs and the signed-in Antigravity catalog are independent.
    if (agent === "addon-agy" && resolved.method === "oauth") {
      return launchFor(input, agent, { provider: "default" }, { ...preference, useAccountModel: true });
    }
    return launchFor(input, agent, { provider: "default" }, preference);
  }
  if (!isProviderConfigurableAgent(agent)) {
    throw new UnroutableCredentialError(resolved.credentialId, resolved.method, agent);
  }
  return launchFor(
    input,
    agent,
    { provider: "copilot", requested: "copilot" },
    preference,
    // An empty/reset binding means suggested defaults, not the legacy file.
    // Only providerLaunchForAgent (legacy) reads deployment mappings.
    resolved.modelMapping ?? {},
  );
}

/** Route a native Codex API-key task through the fixed Responses gateway, preserving native model preferences. */
export function withCodexApiKeyGateway(
  launch: ProviderLaunchResult,
  proxyBaseUrl: string,
  credentialId: string,
): ProviderLaunchResult {
  return {
    ...launch,
    resolved: { provider: "custom", gateway: "codex-apikey" },
    injection: {
      ...launch.injection,
      codexConfigOverrides: [
        ...launch.injection.codexConfigOverrides,
        ...codexApiKeyGatewayOverrides(proxyBaseUrl, credentialId),
      ],
      proxyTokenEnvKey: "CODEX_API_KEY",
    },
  };
}

export function withCodexOAuthGateway(
  launch: ProviderLaunchResult,
  proxyBaseUrl: string,
  credentialId: string,
  gateway: "codex-native-oauth",
  taskProxyToken?: string,
): ProviderLaunchResult {
  return {
    ...launch,
    resolved: { provider: "custom", gateway },
    injection: {
      ...launch.injection,
      ...(taskProxyToken ? { env: { ...launch.injection.env, CODEX_API_KEY: taskProxyToken } } : {}),
      codexConfigOverrides: [
        ...launch.injection.codexConfigOverrides,
        ...codexChatGptOAuthGatewayOverrides(proxyBaseUrl, credentialId),
      ],
      proxyTokenEnvKey: "CODEX_API_KEY",
    },
  };
}

export function claudeApiKeyGatewayBaseUrl(proxyBaseUrl: string, credentialId: string): string {
  return `${proxyBaseUrl.replace(/\/$/, "")}/proxy/gateway/${encodeURIComponent(credentialId)}/claude`;
}

export const DOCKER_GEMINI_REVIEW_PATH = "/proxy/gemini";

export function withDockerGeminiReview(launch: ProviderLaunchResult, proxyBaseUrl: string): ProviderLaunchResult {
  if (!launch.model || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(launch.model)) {
    throw new Error("请为 Docker AGY 评审配置明确的 Gemini 模型");
  }
  return {
    ...launch,
    resolved: { provider: "custom", gateway: "gemini-apikey" },
    injection: {
      ...launch.injection,
      env: { ...launch.injection.env, DEV_AGENT_AGY_REVIEW_GATEWAY: proxyBaseUrl + DOCKER_GEMINI_REVIEW_PATH },
      proxyTokenEnvKey: "DEV_AGENT_AGY_REVIEW_TOKEN",
    },
  };
}

/** Keep native Claude model and effort selection while sending inference through the scoped Messages gateway. */
export function withClaudeApiKeyGateway(
  launch: ProviderLaunchResult, proxyBaseUrl: string, credentialId: string, taskProxyToken?: string,
): ProviderLaunchResult {
  return {
    ...launch,
    resolved: { provider: "custom", gateway: "claude-apikey" },
    injection: {
      ...launch.injection,
      env: { ...launch.injection.env, ANTHROPIC_BASE_URL: claudeApiKeyGatewayBaseUrl(proxyBaseUrl, credentialId),
        ...(taskProxyToken ? { ANTHROPIC_API_KEY: taskProxyToken } : {}) },
      proxyTokenEnvKey: "ANTHROPIC_API_KEY",
    },
  };
}

export async function providerLaunchForAgent(
  input: ProviderConfigInput,
  agent: string,
  request?: ProviderLaunchRequest,
  preference?: LaunchPreferenceContext,
): Promise<ProviderLaunchResult> {
  return launchFor(input, agent, await resolveProviderForLaunch(input, agent, request), preference);
}

/**
 * 两个入口共用的注入体。差别只在 `resolved` 是怎么来的：
 * legacy 读 `providers.json`，enforce 读凭证行的 method。
 */
async function launchFor(
  input: ProviderConfigInput,
  agent: string,
  resolved: ResolvedLaunchProvider,
  preference?: LaunchPreferenceContext & { useAccountModel?: boolean },
  providerModelMapping?: Record<string, string>,
  credentialId?: string,
): Promise<ProviderLaunchResult> {
  // All routes share the same system fallback and layered effort selection.
  const selection = await resolveModelSelection(input.systemPreference ?? {}, input);
  const base = isAgentName(agent) ? selection[agent] : undefined;
  const agentName = isAgentName(agent) ? agent : undefined;
  const source = input.systemPreference ?? {};
  const resolveGate = systemRowPreferred(source);
  const logger = source.logger ?? preferenceWarnLogger;
  let resolvedPreference: ResolvedRunPreference | undefined;
  let degraded = false;
  if (preference?.store && resolveGate) {
    try {
      const layered = await resolveRunPreference({
        store: preference.store,
        ...(agentName ? { explicit: { agent: agentName, ...(preference.explicitModel ? { model: preference.explicitModel } : {}) } } : {}),
        ...(preference.scope ? { scope: preference.scope } : {}),
      });
      resolvedPreference = { ...layered, agentSource: { source: "deployment" } };
    } catch (error) {
      logger.warn(
        { err: error instanceof Error ? { message: error.message, name: error.name } : { message: String(error) }, agent },
        "运行偏好解析失败，本次按系统默认设置启动",
      );
      degraded = true;
    }
  }
  // Provider models come from their binding, so a preference model must not
  // override the mapping or be reported as the source of the injected model.
  if ((resolved.provider !== "default" || (preference?.useAccountModel && !preference.explicitModel)) && resolvedPreference) {
    resolvedPreference = { ...resolvedPreference, model: undefined, modelSource: undefined };
  }
  const preferenceResolved = resolvedPreference !== undefined;
  const preferenceEffective = preferenceResolved
    && (resolvedPreference?.modelSource !== undefined || resolvedPreference?.effortSource !== undefined);
  const effort = preferenceEffective ? resolvedPreference?.effort ?? base?.effort : base?.effort;
  const preferenceState = {
    ...(resolvedPreference ? { preference: resolvedPreference } : {}),
    preferenceResolved,
    preferenceEffective,
    ...(degraded ? { preferenceDegraded: true } : {}),
  };
  if (resolved.provider === "custom") {
    const model = providerModelMapping?.model;
    if (!credentialId || !input.loadCustomProvider || !model) {
      throw new ProviderAuthError(400, "自定义 Provider 缺少凭证或模型映射");
    }
    const provider = await input.loadCustomProvider(credentialId);
    if (!isAgentName(agent) || !customProviderSupportsRunner(provider.method, agent)) {
      throw new UnroutableCredentialError(credentialId, provider.method, agent);
    }
    // phase2 2.8 N7a: with a per-task token in hand (or expected), the CLI is pointed at this server's gateway route and
    // gets the token; the real upstream key stays on the server. Without one the launch is as before (the real key).
    const viaGateway = Boolean(input.taskProxyToken) || Boolean(input.taskProxyTokenExpected);
    return {
      ...customProviderLaunch(resolved, agent, provider.method, provider.secret, model, effort, {
        proxyBaseUrl: input.proxyBaseUrl,
        credentialId,
      }, viaGateway ? { ...(input.taskProxyToken ? { token: input.taskProxyToken } : {}) } : undefined),
      ...preferenceState,
    };
  }
  if (resolved.provider !== "copilot") {
    // Native route: the console's per-agent model choice (if any) rides along.
    // Copilot routes below use their own catalog mapping and ignore it.
    // The same condition that decides whether the system ROW outranks the
    // files decides whether the rows are read at all: a degraded mirror must
    // fall back to the bind-mounted `models.json` wholesale.
    // Per FIELD, not per resolution: an agent configured only in `models.json`
    // must not be blanked by a row that never mentions it.
    const inheritedModel = preferenceEffective ? resolvedPreference?.model ?? base?.model : base?.model;
    const model = preference?.explicitModel ?? (preference?.useAccountModel ? undefined : inheritedModel);
    if (agentName === "opencode" && input.systemPreference && !model) {
      throw new ProviderAuthError(400, "opencode 原生路由缺少模型，请在运行偏好中配置 provider/model");
    }
    const choice = model || effort
      ? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
      : undefined;
    const chosen = agentName ? modelInjection(agentName, choice) : { args: [], codexConfigOverrides: [] };
    return {
      resolved,
      ...(choice?.model ? { model: choice.model } : {}),
      injection: { env: {}, codexConfigOverrides: chosen.codexConfigOverrides, extraArgs: chosen.args },
      ...preferenceState,
    };
  }
  // legacy 下 resolveProviderForLaunch 已先行拦截并降级，这条 throw 不可达；
  // enforce 下路由不再降级，缺令牌必须失败而不是让容器带着空 env 起来。
  // 任务级令牌（P3-2/P3-3）尚未签发时由 taskProxyTokenExpected 表达「本次签得出」。
  if (!input.proxyToken && !input.taskProxyToken && !input.taskProxyTokenExpected) {
    throw new CopilotRouteUnavailableError(
      "Copilot 路由不可用：代理令牌未配置（PROVIDER_AUTH_DIR / proxy-token）",
      agent,
    );
  }
  const overrides = providerModelMapping && isProviderConfigurableAgent(agent)
    ? { [agent]: providerModelMapping }
    : await getCopilotModelSelection(input);
  const catalog = await input.copilotCatalog?.();
  // 每任务令牌覆盖部署级静态令牌；两者皆无时只可能发生在 taskProxyTokenExpected
  // 为真（调用方已确认本次签得出令牌）的路径上，由调用方在拿到签发结果后收口。
  const proxyToken = input.taskProxyToken ?? input.proxyToken;
  const deliverFile = proxyTokenDeliveryFor({
    capability: input.proxyTokenDeliveryCapability ?? "env",
    provider: "copilot",
    tokenAvailable: Boolean(input.taskProxyToken) || Boolean(input.taskProxyTokenExpected),
  }) === "file";
  const gateway = getGateway<CopilotGatewayInput, ProviderLaunchResult>("copilot")!;
  const launch = gateway.launch(
    { agent: agent as AgentName, model: "", effort },
    { resolved, agent, overrides, catalog, proxyBaseUrl: input.proxyBaseUrl, proxyToken, deliverFile, effort },
  );
  return { ...launch, ...preferenceState };
}

/**
 * copilot 分支的输入：`launchFor` 已经解出「本次该用哪个令牌交付方式 / 模型覆盖 /
 * 目录」，profile 本身不重新解析这些，只负责按 agent 组装注入体——这是把
 * Copilot 从 `launchFor` 里搬出来时唯一要跨越的边界。
 */
interface CopilotGatewayInput {
  resolved: ResolvedLaunchProvider;
  agent: string;
  overrides: CopilotModelOverrides;
  catalog: CopilotCatalogModel[] | undefined;
  proxyBaseUrl: string;
  proxyToken: string | undefined;
  deliverFile: boolean;
  effort?: string;
}

function copilotProxyTokenEnv(input: CopilotGatewayInput, name: string): Record<string, string> {
  if (input.deliverFile) {
    return { [PROXY_TOKEN_FILE_ENV]: PROXY_TOKEN_CONTAINER_PATH, [PROXY_TOKEN_ENV_NAME_ENV]: name };
  }
  return input.proxyToken ? { [name]: input.proxyToken } : {};
}

const copilotGatewayProfile: GatewayProfile<CopilotGatewayInput, ProviderLaunchResult> = {
  id: "copilot",
  supportsAgent: (agent) => agent === "claude" || agent === "codex",
  launch(ctx, input) {
    const proxyUrl = `${input.proxyBaseUrl}/proxy/copilot`;
    const catalogIds = input.catalog?.map(model => model.id);
    if (input.agent === "claude") {
      const env = { ...CLAUDE_COPILOT_MODELS, ...(input.overrides.claude ?? {}) };
      for (const model of new Set(Object.values(env))) {
        assertModelInCopilotCatalog(model, catalogIds);
      }
      return {
        resolved: input.resolved,
        model: env.ANTHROPIC_MODEL,
        preferenceResolved: false,
        preferenceEffective: false,
        injection: {
          env: {
            ANTHROPIC_BASE_URL: proxyUrl,
            ...copilotProxyTokenEnv(input, "ANTHROPIC_AUTH_TOKEN"),
            ...env,
          },
          codexConfigOverrides: [],
          extraArgs: ctx.effort ? ["--effort", ctx.effort] : [],
          proxyTokenEnvKey: "ANTHROPIC_AUTH_TOKEN",
        },
      };
    }
    const codexModel = input.overrides.codex?.model ?? CODEX_COPILOT_DEFAULT_MODEL;
    assertModelInCopilotCatalog(codexModel, catalogIds);
    const endpoints = input.catalog?.find(model => model.id === codexModel)?.supportedEndpoints
      ?.map(endpoint => endpoint.replace(/\/+$/, ""));
    // A model without endpoint metadata in a loaded catalog can be a legacy Chat model.
    const responsesPath: CopilotResponsesPath | undefined = input.catalog === undefined || endpoints?.includes("/responses") ? "/responses"
      : endpoints?.includes("/v1/responses") ? "/v1/responses" : undefined;
    if (!responsesPath) {
      throw new ProviderAuthError(400,
        `Copilot 模型 ${codexModel} 不提供 Responses 接口，当前 Codex 无法使用。请在设置页「模型映射」中选择支持 Responses 的模型。`);
    }
    const responsesBase = responsesPath === "/responses" ? proxyUrl : `${proxyUrl}/v1`;
    return {
      resolved: input.resolved,
      model: codexModel,
      preferenceResolved: false,
      preferenceEffective: false,
      injection: {
        // The Responses provider reads the proxy bearer from its configured environment key.
        env: { ...copilotProxyTokenEnv(input, "OPENAI_API_KEY") },
        codexConfigOverrides: [
          `model_provider=${CODEX_PROVIDER_ID}`,
          `model=${codexModel}`,
          ...(ctx.effort ? [`model_reasoning_effort=${ctx.effort}`] : []),
          `disable_response_storage=true`,
          `model_providers.${CODEX_PROVIDER_ID}.name=GitHub Copilot (via CI Agent proxy)`,
          `model_providers.${CODEX_PROVIDER_ID}.base_url=${responsesBase}`,
          `model_providers.${CODEX_PROVIDER_ID}.wire_api=responses`,
          `model_providers.${CODEX_PROVIDER_ID}.env_key=OPENAI_API_KEY`,
          `model_providers.${CODEX_PROVIDER_ID}.requires_openai_auth=false`,
        ],
        extraArgs: [],
        proxyTokenEnvKey: "OPENAI_API_KEY",
        copilotResponsesPath: responsesPath,
      },
    };
  },
};
registerGateway(copilotGatewayProfile);

interface CustomProviderGatewayInput {
  resolved: ResolvedLaunchProvider;
  method: CustomProviderMethod;
  secret: CustomProviderSecret;
  /** Only present for a bridged (`openai_chat_as_anthropic`) launch. */
  bridge?: { proxyBaseUrl: string; credentialId: string };
  /**
   * phase2 2.8 N7a: present when this launch goes through the gateway route `<proxyBaseUrl>/proxy/gateway/<credentialId>`
   * with a per-task token instead of the real key. `token` is absent when the caller issues it after the launch is built
   * and fills `proxyTokenEnvKey` itself.
   */
  gateway?: { baseUrl: string; token?: string };
}

/**
 * One profile per `CustomProviderMethod`, registered under `custom:<method>`.
 * `openai_chat_as_anthropic` shares opencode/claude injection shape with
 * `anthropic_messages`, but points the CLI at OUR OWN proxy
 * (`/proxy/gateway/:credentialId`) instead of the raw OpenAI-shaped upstream —
 * that route runs the request/response through anthropic-openai-bridge.ts
 * before forwarding, which this function itself does not need to know about.
 */
function customProviderGateway(method: CustomProviderMethod): GatewayProfile<CustomProviderGatewayInput, ProviderLaunchResult> {
  return {
    id: `custom:${method}`,
    supportsAgent: (agent) => customProviderSupportsRunner(method, agent),
    launch(ctx, input): ProviderLaunchResult {
      const { secret, gateway } = input;
      assertModelId(ctx.model);
      // The key the CLI presents: the per-task token through the gateway (none yet when it is issued later), else the real key.
      const keyEnv = (name: string): Record<string, string> => gateway
        ? gateway.token ? { [name]: gateway.token } : {}
        : { [name]: secret.apiKey };
      const tokenKey = (name: string) => gateway ? { proxyTokenEnvKey: name } : {};
      const common = {
        resolved: input.resolved,
        model: ctx.model,
        redactSecrets: [secret.apiKey],
        preferenceResolved: false,
        preferenceEffective: false,
      } as const;
      if (ctx.agent === "codex") {
        const providerId = "ci_agent_custom";
        return {
          ...common,
          injection: {
            env: keyEnv("OPENAI_API_KEY"),
            codexConfigOverrides: [
              `model_provider=${providerId}`,
              `model=${ctx.model}`,
              ...(ctx.effort ? [`model_reasoning_effort=${ctx.effort}`] : []),
              `disable_response_storage=true`,
              `model_providers.${providerId}.name=Custom Provider`,
              // The gateway's OpenAI endpoints sit under /v1 (codex appends /chat/completions or /responses).
              `model_providers.${providerId}.base_url=${gateway ? `${gateway.baseUrl}/v1` : secret.baseUrl}`,
              `model_providers.${providerId}.wire_api=${method === "openai_responses" ? "responses" : "chat"}`,
              `model_providers.${providerId}.requires_openai_auth=true`,
            ],
            extraArgs: [],
            ...tokenKey("OPENAI_API_KEY"),
          },
        };
      }
      // A bridged method's Claude/opencode base URL is OUR proxy, not the
      // upstream's own endpoint — the upstream never sees an Anthropic-shaped
      // request, our proxy translates it there. Claude's Anthropic SDK
      // appends `/v1/messages` itself; opencode's `@ai-sdk/anthropic` only
      // appends `/messages` (see vercel/ai#15542), so its base URL needs the
      // `/v1` this route is actually registered under.
      const bridgeBaseUrl = input.bridge
        ? `${input.bridge.proxyBaseUrl.replace(/\/$/, "")}/proxy/gateway/${input.bridge.credentialId}`
        : undefined;
      const anthropicBaseUrl = gateway
        ? gateway.baseUrl
        : method === "openai_chat_as_anthropic" && bridgeBaseUrl
        ? bridgeBaseUrl
        : claudeAnthropicBaseUrl(secret.baseUrl);
      if (ctx.agent === "claude") {
        return {
          ...common,
          injection: {
            env: {
              // Claude's Anthropic SDK appends /v1/messages itself. Discovery and
              // opencode instead consume the versioned endpoint stored by the UI.
              ANTHROPIC_BASE_URL: gateway && method === "anthropic_messages" ? `${anthropicBaseUrl}/claude` : anthropicBaseUrl,
              ...keyEnv("ANTHROPIC_API_KEY"),
              ANTHROPIC_MODEL: ctx.model,
              ANTHROPIC_DEFAULT_HAIKU_MODEL: ctx.model,
              ANTHROPIC_DEFAULT_SONNET_MODEL: ctx.model,
              ANTHROPIC_DEFAULT_OPUS_MODEL: ctx.model,
            },
            codexConfigOverrides: [],
            extraArgs: ctx.effort ? ["--effort", ctx.effort] : [],
            ...tokenKey("ANTHROPIC_API_KEY"),
          },
        };
      }
      const providerId = "ci-agent-custom";
      const npm = method === "anthropic_messages" || method === "openai_chat_as_anthropic"
        ? "@ai-sdk/anthropic"
        : "@ai-sdk/openai-compatible";
      // Multi-model OpenCode profile (feature 1): publish every configured
      // model alongside the one this launch actually starts with, so the
      // runtime config genuinely matches what the console configured — the
      // launch itself still pins `ctx.model` via --model.
      const currentModelEntry = secret.models?.find((entry) => entry.id === ctx.model);
      const extraModels = secret.models?.filter((entry) => entry.id !== ctx.model) ?? [];
      return {
        ...common,
        injection: {
          env: {
            ...keyEnv("CI_AGENT_CUSTOM_PROVIDER_API_KEY"),
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              provider: {
                [providerId]: {
                  npm,
                  name: "Custom Provider",
                  options: {
                    // Through the gateway every method's endpoints sit under /v1 (the SDKs append /chat/completions or /messages).
                    baseURL: gateway || method === "openai_chat_as_anthropic" ? `${anthropicBaseUrl}/v1` : secret.baseUrl,
                    apiKey: "{env:CI_AGENT_CUSTOM_PROVIDER_API_KEY}",
                  },
                  models: {
                    [ctx.model]: { name: currentModelEntry?.name ?? ctx.model },
                    ...Object.fromEntries(extraModels.map((entry) => [entry.id, { name: entry.name ?? entry.id }])),
                  },
                },
              },
            }),
          },
          codexConfigOverrides: [],
          extraArgs: ["--model", `${providerId}/${ctx.model}`, ...(ctx.effort ? ["--variant", ctx.effort] : [])],
          ...tokenKey("CI_AGENT_CUSTOM_PROVIDER_API_KEY"),
        },
      };
    },
  };
}
for (const method of CUSTOM_PROVIDER_METHODS) {
  registerGateway(customProviderGateway(method));
}

function customProviderLaunch(
  resolved: ResolvedLaunchProvider,
  agent: AgentName,
  method: CustomProviderMethod,
  secret: CustomProviderSecret,
  model: string,
  effort?: string,
  bridge?: { proxyBaseUrl: string; credentialId: string },
  viaGateway?: { token?: string },
): ProviderLaunchResult {
  const profile = getGateway<CustomProviderGatewayInput, ProviderLaunchResult>(`custom:${method}`)!;
  const gateway = viaGateway && bridge
    ? { baseUrl: `${bridge.proxyBaseUrl.replace(/\/$/, "")}/proxy/gateway/${bridge.credentialId}`, ...viaGateway }
    : undefined;
  return profile.launch({ agent, model, effort }, { resolved, method, secret, bridge, ...(gateway ? { gateway } : {}) });
}

/**
 * Launch preflight against Copilot's catalog.
 *
 * A model the integrator does not serve is rejected by the upstream on EVERY
 * inference call, so the task only fails after the container is up and the
 * error text is buried in runner logs. Catching it here turns a silent 400
 * into an operator-actionable message that names the settings page.
 *
 * `undefined` ids mean the catalog could not be read — never a reason to block
 * a launch that used to work.
 */
function assertModelInCopilotCatalog(model: string, catalogIds: string[] | undefined): void {
  if (catalogIds === undefined || catalogIds.includes(model)) {
    return;
  }
  if (catalogIds.length === 0) {
    throw new ProviderAuthError(400, "当前 Copilot 账号没有可用的聊天模型；请检查账号的模型权限或切换凭证后重试");
  }
  throw new ProviderAuthError(400, copilotCatalogMissModelMessage(model, catalogIds));
}

/** Suggests ids from the same family first — a Claude run wants Claude ids. */
function copilotCatalogMissModelMessage(model: string, catalogIds: string[]): string {
  const vendor = model.split(/[-/.]/)[0]?.toLowerCase() ?? "";
  const sameVendor = vendor ? catalogIds.filter((id) => id.toLowerCase().includes(vendor)) : [];
  const examples = (sameVendor.length > 0 ? sameVendor : catalogIds).slice(0, 3);
  return `Copilot 目录中没有模型 ${model}；请在设置页「模型映射」中改为目录内的模型（例如 ${examples.join("、")}）`;
}

/**
 * D4 write-back: the provider a launch ACTUALLY used, stamped onto the task
 * payload so the console can show it after the fact. Kept alongside the
 * reserved `providerRequest` channel rather than replacing it — one is intent,
 * the other is outcome.
 */
export interface ProviderResolvedRecord {
  actual: ProviderName;
  gateway?: ResolvedLaunchProvider["gateway"];
  requested?: Exclude<ProviderName, "custom">;
  degradedReason?: ProviderDegradedReason;
  /**
   * Which native credential shape the launch used. Recorded AT LAUNCH because
   * the console shows it as a fact about the run; reading it live from the
   * credential store made old tasks change their reported method whenever an
   * operator switched from an API key to OAuth.
   */
  nativeMethod?: "apiKey" | "oauth" | "unknown";
  /**
   * Model the launch requested — the copilot mapping's primary id or the
   * console-chosen native default. Recorded because both are operator-
   * configurable: re-deriving from today's config would make a finished task
   * claim a model it never used.
   */
  model?: string;
  /** Effective effort pinned by a Substrate review before launching the remote Actor. */
  modelEffort?: string;
  /** AgentCredential.id of the credential this launch used. */
  credentialId?: string;
  /** The grant used for this addon task. Rebinding the account creates a different grant. */
  addonBindingId?: string;
  /**
   * Owner username sampled AT LAUNCH, for the same reason as `nativeMethod`:
   * a later rename must not rewrite what a finished task reports.
   */
  ownerUsername?: string;
  /** Credential label snapshot. Task detail only — never logs or GitLab notes. */
  label?: string;
  source?: TaskAuthCredentialSource;
  /**
   * Which layer supplied the model/effort this launch injected. Written only
   * when the layered resolution ACTUALLY drove the launch, so that a `legacy`
   * deployment — where the values come from `models.json` — never
   * gets a layer attributed to it.
   */
  preference?: TaskRunPreference;
}

export interface MergeProviderResolvedOptions {
  nativeMethod?: "apiKey" | "oauth" | "unknown";
  model?: string;
  modelEffort?: string;
  credential?: CredentialAttribution;
  addonBindingId?: string;
  preference?: TaskRunPreference;
}

const PREFERENCE_SOURCES: ReadonlySet<string> = new Set<TaskPreferenceSource>([
  "explicit",
  "project",
  "group",
  "user",
  "system",
  "deployment",
]);

/**
 * The preference record to stamp, or undefined when the layered resolution did
 * not actually drive this launch.
 *
 * The single place the two gates of P1b-3 §8 are read: `preferenceEffective`
 * already means "the injected model/effort came from the resolver", so this
 * function never re-derives the deployment mode or the system-row precedence.
 */
export function preferenceRecordFromLaunch(launch: {
  preference?: ResolvedRunPreference;
  preferenceEffective: boolean;
}): TaskRunPreference | undefined {
  if (!launch.preferenceEffective || !launch.preference) {
    return undefined;
  }
  const { model, effort, modelSource, effortSource } = launch.preference;
  const record: TaskRunPreference = {
    ...(model && modelSource ? { model: preferenceField(model, modelSource) } : {}),
    ...(effort && effortSource ? { effort: preferenceField(effort, effortSource) } : {}),
  };
  return record.model || record.effort ? record : undefined;
}

function preferenceField(value: string, source: PreferenceFieldSource): TaskPreferenceField {
  return {
    value,
    source: source.source,
    ...(source.ref ? { ref: source.ref } : {}),
  };
}

/**
 * Per FIELD, not per record: a payload hand-edited into an unknown layer for
 * `model` must not take a perfectly readable `effort` down with it. A `ref`
 * that is not a usable string is dropped on its own — the value and layer are
 * still true, and passing a number through would have the console render
 * "（来自 群组 123）".
 */
function preferenceFromRaw(raw: unknown): TaskRunPreference | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const { model, effort } = raw as Record<string, unknown>;
  const modelField = preferenceFieldFromRaw(model);
  const effortField = preferenceFieldFromRaw(effort);
  const record: TaskRunPreference = {
    ...(modelField ? { model: modelField } : {}),
    ...(effortField ? { effort: effortField } : {}),
  };
  return record.model || record.effort ? record : undefined;
}

function preferenceFieldFromRaw(raw: unknown): TaskPreferenceField | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const { value, source, ref } = raw as Record<string, unknown>;
  if (typeof value !== "string" || !value.trim() || typeof source !== "string" || !PREFERENCE_SOURCES.has(source)) {
    return undefined;
  }
  return {
    value,
    source: source as TaskPreferenceSource,
    ...(typeof ref === "string" && ref.trim() ? { ref } : {}),
  };
}

export function mergeProviderResolvedPayload(
  payload: unknown,
  resolved: ResolvedLaunchProvider,
  options: MergeProviderResolvedOptions = {},
): Record<string, unknown> {
  const { nativeMethod, model, modelEffort, credential, preference } = options;
  const base = payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : { webhook: payload };
  return {
    ...base,
    providerResolved: {
      actual: resolved.provider,
      ...(resolved.gateway ? { gateway: resolved.gateway } : {}),
      ...(resolved.requested ? { requested: resolved.requested } : {}),
      ...(resolved.degradedReason ? { degradedReason: resolved.degradedReason } : {}),
      ...(resolved.provider === "default" && nativeMethod ? { nativeMethod } : {}),
      ...(model ? { model } : {}),
      ...(modelEffort ? { modelEffort } : {}),
      // Attribution is recorded on copilot routes too: the credential model
      // covers both upstreams (design decision 12).
      ...(credential
        ? {
          credentialId: credential.credentialId,
          ...(options.addonBindingId ? { addonBindingId: options.addonBindingId } : {}),
          ownerUsername: credential.ownerUsername,
          label: credential.label,
          source: credential.source,
        }
        : {}),
      ...(preference ? { preference } : {}),
    } satisfies ProviderResolvedRecord,
  };
}

/**
 * Strips the previous run's leftovers when copying a payload onto a NEW task (rerun).
 *
 * `providerResolved` is an outcome of one specific launch, not an input: a
 * rerun has not started yet, may pick a different agent, and will resolve its
 * own provider. Copying it verbatim would make a PENDING task claim it already
 * ran on an upstream it has never contacted. The credential scope retry count
 * is the same kind of residue: inheriting a spent budget makes a rerun give up
 * on the first GitLab hiccup, which is exactly what the user is retrying past.
 */
export function payloadWithoutProviderResolved(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const record = payload as Record<string, unknown>;
  if (!("providerResolved" in record) && !(CREDENTIAL_SCOPE_RETRY_COUNT_KEY in record)) {
    return payload;
  }
  const {
    providerResolved: _dropped,
    [CREDENTIAL_SCOPE_RETRY_COUNT_KEY]: _retryCount,
    ...rest
  } = record;
  return rest;
}

// Runtime receipts and sandbox routes belong to the source Task only; a rerun
// that inherited one would be judged against the source Task's execution.
const SOURCE_TASK_RUNTIME_FIELDS = [
  "providerPreResolved", "runnerSandbox", "axNativeResult", "axNativeStageResults", "axIssueDraftPublication",
  "runnerControlledBackend", "runnerControlledStop", "runnerControlledRetirement", "runnerControlledFailureStop",
  "runnerControlledBootstrapFailureStop", "runnerControlledBackendStop", "runnerControlledMrPostflight",
  // 2.9 R2a: the route a Task was claimed on (runner-route.ts); a rerun decides its own.
  "runnerRoute",
  "fixPreview", "fixPreviewRetry", "taskBranchReadback",
  "substrateRebasePublication", "dockerCommitsPublication",
  "dockerPlaywrightReview",
  "dockerVisualReview", "reviewBrowserOffTaskId",
  "substrateVisualVerification", "substrateVisualVerificationTrigger",
  "runnerSubstrateReview",
  "addonVersion",
  "substrateWorkerWait",
  "projectCapacityWait",
  // D-72 MR-3: the recovery retention count (worker.ts); a rerun starts from zero.
  "axRecoveryRetention", "axWorkerCapacityWait", "axBrowserPublisher", "agyMrPatch",
] as const;

/**
 * Same reasoning as `payloadWithoutProviderResolved`, but for the CREATION-time
 * pre-resolution snapshot written by the launch gate (#82 P2-2).
 *
 * Kept separate rather than folded into the function above: that one is also
 * used outside rerun, and a snapshot from a week ago surviving into a fresh
 * task would be rendered by the task detail view as the task's current
 * credential attribution while the worker uses something else entirely.
 *
 * `providerRequest` is deliberately NOT stripped — it is the trigger's explicit
 * intent, which is exactly what a rerun inherits.
 */
export function payloadWithoutProviderPreResolved(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const record = payload as Record<string, unknown>;
  if (!SOURCE_TASK_RUNTIME_FIELDS.some(key => key in record)) {
    return payload;
  }
  const rest = { ...record };
  for (const key of SOURCE_TASK_RUNTIME_FIELDS) delete rest[key];
  return rest;
}

export function providerResolvedFromTask(task: { payload: unknown }): ProviderResolvedRecord | undefined {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const raw = (payload as { providerResolved?: unknown }).providerResolved;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const { actual, gateway, requested, degradedReason, nativeMethod, model, modelEffort, credentialId, addonBindingId, ownerUsername, label, source, preference } =
    raw as Record<string, unknown>;
  if (actual !== "copilot" && actual !== "default" && actual !== "custom") {
    return undefined;
  }
  const preferenceRecord = preferenceFromRaw(preference);
  return {
    actual,
    ...(gateway === "codex-apikey" || gateway === "codex-native-oauth" || gateway === "claude-apikey" ||
      gateway === "gemini-apikey" || gateway === "agy-native-oauth" ? { gateway } : {}),
    ...(requested === "copilot" || requested === "default" ? { requested } : {}),
    ...(degradedReason === "copilot_not_connected" || degradedReason === "proxy_token_unavailable"
      || degradedReason === "copilot_token_invalid" || degradedReason === "copilot_unreachable"
      ? { degradedReason }
      : {}),
    ...(nativeMethod === "apiKey" || nativeMethod === "oauth" || nativeMethod === "unknown"
      ? { nativeMethod }
      : {}),
    ...(typeof model === "string" && model ? { model } : {}),
    ...(typeof modelEffort === "string" && modelEffort ? { modelEffort } : {}),
    // The attribution fields are validated independently of each other: a
    // record hand-edited into an unknown `source` should still surface the
    // owner it names. Only `actual` can void the whole record.
    ...(typeof credentialId === "string" && credentialId ? { credentialId } : {}),
    ...(typeof addonBindingId === "string" && addonBindingId ? { addonBindingId } : {}),
    ...(typeof ownerUsername === "string" && ownerUsername ? { ownerUsername } : {}),
    ...(typeof label === "string" && label ? { label } : {}),
    ...(source === "explicit" || source === "project" || source === "group" || source === "system"
      ? { source }
      : {}),
    ...(preferenceRecord ? { preference: preferenceRecord } : {}),
  };
}
