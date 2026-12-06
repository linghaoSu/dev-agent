import { readFile } from "node:fs/promises";
import path from "node:path";

import { AUTH_CONFIGURABLE_AGENTS, getAgentAuthStatuses, type AgentAuthStatus, type AuthConfigurableAgent } from "./agent-auth.ts";
import { ProviderAuthError, isProviderConfigurableAgent, type CopilotModelCatalog, type CopilotStatus } from "./provider-auth.ts";
import { AGENT_EFFORT_OPTIONS } from "./model-selection.ts";
import { resolveModelSelection, type SystemPreferenceSource } from "./run-preference.ts";
import { readOpencodeCatalog, type OpencodeCatalog } from "./opencode-catalog.ts";
import { isCustomProviderMethod } from "./custom-provider.ts";
import {
  copilotEffectiveModels,
  copilotModelSlotsForAgent,
  copilotPrimaryModel,
  providerResolvedFromTask,
  type ProviderConfigInput,
} from "./provider-config.ts";
import { serializeFileWrites, writeJsonFileAtomic } from "./file-write-queue.ts";
import type { AppConfig } from "./config.ts";
import type { CredentialMethod } from "./store.ts";
import type { TaskAuthSource } from "@ci-agent/shared";

/**
 * The unified "认证来源" resource (D1): one view over what used to be two
 * separate concepts — `agent-auth.ts` (native credential files) and
 * `provider-config.ts` (which upstream an agent is routed to).
 *
 * The console only ever learns PRESENCE and shape, never a secret value; that
 * invariant is inherited from both underlying modules and must survive here.
 */

/**
 * `apiKey` / `oauth` — the agent runs on its own credentials, written by the
 *                      console into the mounted config dir.
 * `copilot` / `custom` — routed through a provider; the native credential (if
 *                        any) is kept but unused.
 * `none`             — nothing configured for this agent yet.
 */
export type AuthSourceKind = "apiKey" | "oauth" | "copilot" | "custom" | "none";

/** Body-level source selector for `PUT /api/auth-sources/:agent`. */
export type AuthSourceInput = "apiKey" | "oauth" | "copilot" | "default";

/**
 * Why a probe returned the verdict it did. A CLOSED VOCABULARY, deliberately:
 * the probe's own stdout/stderr is attacker-influenced (a deployment can point
 * the runner at any executable, and a credential value can end up echoed into
 * it), and `verification.json` is summarised through a GET that is open to
 * every console user. Only these codes are persisted; the raw tail never
 * leaves the manager-authenticated POST response.
 */
export type AuthVerificationCode =
  | "ok"
  | "exit_nonzero"
  | "timeout"
  | "runner_unavailable"
  | "credential_changed"
  | "copilot_exchange_failed"
  | "provider_probe_failed"
  /** A live check got no verdict from the provider (network, outage, probe fault). */
  | "upstream_unconfirmed";

/** Operator-facing text per code, safe to serve to any reader. */
export const AUTH_VERIFICATION_CODE_TEXT: Record<AuthVerificationCode, string> = {
  ok: "验证通过",
  exit_nonzero: "验证失败：凭证被上游拒绝",
  timeout: "验证超时（60s）",
  // A Docker deployment without a runner and a transient AX sandbox failure
  // share this refusal; neither is a verdict, and both are worth retrying.
  runner_unavailable: "运行环境暂不可用（未启用容器 Runner 或 AX 沙箱临时故障），凭证状态未改变，请稍后重试",
  credential_changed: "验证期间凭证已被覆盖，结果作废",
  copilot_exchange_failed: "GitHub Copilot 令牌交换失败",
  provider_probe_failed: "Provider 连接或模型目录验证失败",
  upstream_unconfirmed: "未能确认上游是否接受凭证（网络、上游服务或探针异常），请稍后重试",
};

/**
 * Last real probe of this agent's credentials. `null` = never verified.
 *
 * `at` is nullable because a Copilot-routed agent can be legitimately verified
 * (the connection itself is the proof) without any probe having run at a known
 * time — the UI then renders the verdict with no timestamp.
 *
 * `message` is DERIVED from `code`, never the probe's own output.
 */
export interface AuthSourceVerification {
  ok: boolean;
  at: string | null;
  code: AuthVerificationCode;
  message?: string;
}

export interface AuthSourceEntry {
  agent: AuthConfigurableAgent;
  source: AuthSourceKind;
  /** Whether the SELECTED source can currently launch a task. */
  configured: boolean;
  /** Native credential presence, independent of the selected source. */
  nativeConfigured: boolean;
  nativeMethod?: AgentAuthStatus["method"];
  nativeUpdatedAt?: string;
  verified: AuthSourceVerification | null;
  /** Effective upstream models — copilot source only (override over default). */
  models?: string[];
  /**
   * The configurable copilot mapping (D5): every slot with its suggested id and
   * the operator's override, if any. Present for codex/claude on BOTH routes so
   * the console can show the mapping before switching to copilot.
   */
  copilotModels?: {
    slots: Array<{
      key: string;
      label: string;
      defaultModel: string;
      model?: string;
      /**
       * Whether the EFFECTIVE id exists in the connected account's catalog.
       * Absent when no catalog could be read — the console must not render
       * "unknown" as "wrong".
       */
      inCatalog?: boolean;
    }>;
  };
  /**
   * Set when at least one slot's effective id is missing from the catalog.
   * Surfaced ahead of a launch because the upstream only rejects the id once
   * the runner is already up.
   */
  copilotModelsWarning?: string;
  /**
   * Console-chosen default model for the native route (`PUT
   * /api/auth-sources/:agent/model`). Absent means the CLI's own default.
   * Not applied while the agent is routed through a mapped provider.
   */
  model?: string;
  /** Console-chosen reasoning effort; applies on BOTH routes (a CLI flag). */
  effort?: string;
  /**
   * Values the console may offer for `effort`. Fixed enums for claude/codex;
   * for opencode the variants of the CURRENTLY selected model, so an empty
   * list means "this model has no tiers", not "unsupported".
   */
  effortOptions: string[];
  /** opencode's locally probed model catalog; absent until first fetched. */
  catalog?: OpencodeCatalog;
}

export interface AuthSourcesOverview {
  copilot: CopilotStatus & {
    /** Models the connected account may be pinned to; absent when unavailable. */
    catalog?: CopilotModelCatalog;
    /** Why the catalog is missing — short, safe text; never a token value. */
    catalogError?: string;
  };
  agents: AuthSourceEntry[];
  /**
   * True when the caller may read this resource but not mutate it. D3 renders
   * a per-card lock from this rather than swallowing a 403: a non-manager sees
   * real state, and only PUT/verify are refused.
   */
  readOnly: boolean;
}

const VERIFICATION_FILE = "verification.json";

/**
 * A stored verdict, tagged with WHICH route produced it. Without `source` a
 * failed Copilot probe cannot be told apart from a failed native one, and the
 * overview would have to guess whether the record still applies.
 */
export interface StoredVerification extends AuthSourceVerification {
  source: "native" | "copilot";
}

type VerificationRecord = Partial<Record<AuthConfigurableAgent, StoredVerification>>;

function isVerificationCode(value: unknown): value is AuthVerificationCode {
  return typeof value === "string" && value in AUTH_VERIFICATION_CODE_TEXT;
}

export async function readVerifications(dir: string | undefined): Promise<VerificationRecord> {
  if (!dir) {
    return {};
  }
  try {
    const parsed = JSON.parse(await readFile(path.join(dir, VERIFICATION_FILE), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const record: VerificationRecord = {};
    for (const agent of AUTH_CONFIGURABLE_AGENTS) {
      const entry = (parsed as Record<string, unknown>)[agent];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const { ok, at, code, source } = entry as Record<string, unknown>;
        if (typeof ok !== "boolean") {
          continue;
        }
        // `code` is the authority for the message; a record written by an
        // older build has none, so fall back by verdict rather than trusting
        // any `message` string that may be sitting in the file.
        const resolved: AuthVerificationCode = isVerificationCode(code) ? code : ok ? "ok" : "exit_nonzero";
        record[agent] = {
          ok,
          at: typeof at === "string" ? at : null,
          code: resolved,
          message: AUTH_VERIFICATION_CODE_TEXT[resolved],
          source: source === "copilot" ? "copilot" : "native",
        };
      }
    }
    return record;
  } catch {
    return {};
  }
}

/**
 * Replaces one agent's record; `undefined` clears it. Clearing is what a
 * credential overwrite does — a verification result describes the credential
 * that produced it, so it must not outlive that credential.
 *
 * Serialised per file: this is a read-modify-write over a record shared by
 * both agents, so two concurrent probes would otherwise lose one verdict.
 */
export async function writeVerification(
  dir: string | undefined,
  agent: AuthConfigurableAgent,
  result: StoredVerification | undefined,
): Promise<void> {
  if (!dir) {
    return;
  }
  const file = path.join(dir, VERIFICATION_FILE);
  await serializeFileWrites(file, async () => {
    const current = await readVerifications(dir);
    if (result) {
      // Persist ONLY the closed-vocabulary fields. `message` is recomputed on
      // read from `code`, so no free text can enter the file.
      current[agent] = {
        ok: result.ok,
        at: result.at,
        code: result.code,
        source: result.source,
      } as StoredVerification;
    } else {
      delete current[agent];
    }
    await writeJsonFileAtomic(file, `${JSON.stringify(current, null, 2)}\n`);
  });
}

/** A `system`-scoped credential row's verification verdict (#82). */
export interface SystemCredentialVerification {
  ok: boolean;
  at?: string;
  /** The row's raw value; a migrated row may carry a code outside the closed vocabulary. */
  code?: string;
  /** The row's fingerprint, used as the freshness test below. */
  fingerprint?: string;
}

export interface CredentialVerificationSource {
  /**
   * system 层真正会命中的凭证行。credentialId 只在服务端内部用于精确验证，
   * 不进入公开 overview；method 决定 Runner 状态显示哪类来源。
   */
  systemCredentialRoutes: () => Promise<Partial<Record<AuthConfigurableAgent, SystemCredentialRoute>>>;
}

export interface SystemCredentialRoute {
  credentialId: string;
  method: CredentialMethod;
  /** Provider model already supplied by the winning runner binding. */
  model?: string;
  modelMapping?: Record<string, string>;
  verification?: SystemCredentialVerification;
}

function sourceForSystemRoute(method: CredentialMethod): AuthSourceKind {
  if (method === "apikey") return "apiKey";
  if (method === "oauth") return "oauth";
  if (method === "copilot") return "copilot";
  return isCustomProviderMethod(method) ? "custom" : "none";
}

/** An empty route snapshot must stay distinguishable from an unavailable one. */
async function readSystemCredentialRoutes(load: CredentialVerificationSource["systemCredentialRoutes"] | undefined) {
  if (load) {
    try {
      return await load();
    } catch {
      // Never replace an unknown binding decision with deployment-global files.
    }
  }
  throw new ProviderAuthError(503, "暂时无法确认 Runner 凭证路由，请稍后重试");
}

export async function getAuthSourcesOverview(input: {
  config: Pick<AppConfig, "codexHome" | "claudeConfigDir" | "opencodeConfigDir" | "cursorConfigDir" | "providerAuthDir">;
  providerInput: Pick<ProviderConfigInput, "providerAuthDir">;
  copilotStatus: CopilotStatus;
  readOnly: boolean;
  /**
   * Loads the Copilot model catalog. Injected (and allowed to fail) because the
   * overview is the console's polling endpoint: a GitHub outage must degrade
   * the model list, not the whole认证来源 page.
   */
  copilotCatalog?: (credentialId: string) => Promise<CopilotModelCatalog>;
  /** Read the model choice the same way a launch does, so the console cannot show a value tasks will not get. */
  systemPreference?: SystemPreferenceSource;
  /**
   * The system-layer credential routes (#82); routing and verdicts both come
   * from credential bindings. Absent or failing answers 503.
   */
  credentialVerification?: CredentialVerificationSource;
  /**
   * Whether the caller may see operator-only free text (`verified.message`,
   * `copilot.catalogError`). Deliberately NOT `readOnly`: that flag also turns
   * on when the deployment merely cannot mutate right now, and reusing it
   * would silently strip detail from an operator during maintenance.
   */
  operatorDetail?: boolean;
}): Promise<AuthSourcesOverview> {
  const [statuses, models, opencodeCatalog, systemCredentialRoutes] = await Promise.all([
    getAgentAuthStatuses(input.config),
    resolveModelSelection(input.systemPreference ?? {}, input.providerInput),
    readOpencodeCatalog(input.providerInput.providerAuthDir),
    readSystemCredentialRoutes(input.credentialVerification?.systemCredentialRoutes),
  ]);
  const credentialIds = new Set(Object.values(systemCredentialRoutes)
    .flatMap(route => route?.method === "copilot" ? [route.credentialId] : []));
  const readCatalog = input.copilotCatalog;
  const catalogs = new Map(await Promise.all([...credentialIds].map(async id =>
    [id, await copilotWithCatalog(readCatalog && (() => readCatalog(id)))] as const)));
  const copilot = {
    ...input.copilotStatus,
    ...(catalogs.size === 1 ? catalogs.values().next().value : {}),
  };
  const agents = AUTH_CONFIGURABLE_AGENTS.map((agent): AuthSourceEntry => {
    const status = statuses.find((item) => item.agent === agent);
    const systemRoute = systemCredentialRoutes[agent];
    const viaCopilot = systemRoute?.method === "copilot";
    const nativeConfigured = Boolean(status?.configured);
    const catalog = viaCopilot ? catalogs.get(systemRoute.credentialId)?.catalog : undefined;
    const catalogIds = catalog ? new Set(catalog.models.map(model => model.id)) : undefined;
    const copilotOverrides = viaCopilot && systemRoute.modelMapping ? { [agent]: systemRoute.modelMapping } : {};
    return {
      agent,
      source: systemRoute ? sourceForSystemRoute(systemRoute.method) : "none",
      // The selected row is the credential; a stale deployment-global native
      // file says nothing about the next task.
      configured: Boolean(systemRoute),
      nativeConfigured,
      ...(status?.method ? { nativeMethod: status.method } : {}),
      ...(status?.updatedAt ? { nativeUpdatedAt: status.updatedAt } : {}),
      verified: systemRoute?.verification ? credentialRowVerification(systemRoute.verification) : null,
      ...(viaCopilot && isProviderConfigurableAgent(agent)
        ? { models: copilotEffectiveModels(agent, copilotOverrides) }
        : {}),
      ...(isProviderConfigurableAgent(agent) ? copilotModelsView(agent, copilotOverrides, catalogIds) : {}),
      ...(models[agent]?.model ? { model: models[agent]!.model } : {}),
      ...(models[agent]?.effort ? { effort: models[agent]!.effort } : {}),
      effortOptions: effortOptionsFor(agent, models[agent]?.model, opencodeCatalog),
      ...(agent === "opencode" && opencodeCatalog ? { catalog: opencodeCatalog } : {}),
    };
  });
  const overview: AuthSourcesOverview = {
    copilot,
    agents,
    readOnly: input.readOnly,
  };
  return input.operatorDetail === false ? withoutOperatorDetail(overview) : overview;
}

function credentialRowVerification(row: SystemCredentialVerification): AuthSourceVerification {
  // `code` must be narrowed, not asserted: the column is typed `string` and a
  // migrated row can carry a value outside the closed vocabulary the console's
  // union depends on. Same fallback as `readVerifications`.
  const code: AuthVerificationCode = isVerificationCode(row.code) ? row.code : row.ok ? "ok" : "exit_nonzero";
  return {
    ok: row.ok,
    at: row.at ?? null,
    code,
    // The RAW code, so a migrated dirty value still yields text instead of a
    // blank cell. Inlined rather than imported from credential-verify.ts,
    // which already depends on this module.
    message: AUTH_VERIFICATION_CODE_TEXT[(row.code ?? code) as AuthVerificationCode] ?? "验证状态未知",
  };
}

/**
 * Strips the two operator-only free-text fields and nothing else. The field
 * skeleton — including `verified.code` — stays: it is a closed enum, and
 * dropping `verified` entirely would blank the 已验证/未验证 badge for every
 * ordinary console user.
 */
function withoutOperatorDetail(overview: AuthSourcesOverview): AuthSourcesOverview {
  const { catalogError: _catalogError, ...copilot } = overview.copilot;
  return {
    ...overview,
    copilot,
    agents: overview.agents.map((entry) => {
      if (!entry.verified) return entry;
      const { message: _message, ...verified } = entry.verified;
      return { ...entry, verified };
    }),
  };
}

/**
 * Slots plus a catalog verdict per slot. Validation is best-effort by design:
 * with no catalog the console shows the mapping exactly as before.
 */
function copilotModelsView(
  agent: Extract<AuthConfigurableAgent, "codex" | "claude">,
  overrides: Parameters<typeof copilotModelSlotsForAgent>[1],
  catalogIds: Set<string> | undefined,
): Pick<AuthSourceEntry, "copilotModels" | "copilotModelsWarning"> {
  const slots = copilotModelSlotsForAgent(agent, overrides).map((slot) => ({
    ...slot,
    ...(catalogIds ? { inCatalog: catalogIds.has(slot.model ?? slot.defaultModel) } : {}),
  }));
  const missing = [...new Set(slots.filter((slot) => slot.inCatalog === false).map((slot) => slot.model ?? slot.defaultModel))];
  return {
    copilotModels: { slots },
    ...(missing.length > 0
      ? { copilotModelsWarning: `以下模型不在当前 Copilot 目录中：${missing.join("、")}` }
      : {}),
  };
}

/**
 * claude/codex publish a fixed effort enum; opencode's variants belong to the
 * SELECTED model, so switching models changes the offered tiers (and an
 * unknown/unset model offers none).
 */
function effortOptionsFor(
  agent: AuthConfigurableAgent,
  model: string | undefined,
  catalog: OpencodeCatalog | undefined,
): string[] {
  if (agent !== "opencode") {
    return [...AGENT_EFFORT_OPTIONS[agent]];
  }
  if (!model || !catalog) return [];
  return catalog.models.find((entry) => entry.id === model)?.variants ?? [];
}

/** Its bound account's catalog can be unavailable while the rest of the overview remains readable. */
async function copilotWithCatalog(
  load: (() => Promise<CopilotModelCatalog>) | undefined,
): Promise<Pick<AuthSourcesOverview["copilot"], "catalog" | "catalogError">> {
  if (!load) return {};
  try {
    return { catalog: await load() };
  } catch (error) {
    return {
      catalogError: error instanceof Error && error.message
        ? `无法获取 Copilot 模型目录：${error.message}`
        : "无法获取 Copilot 模型目录",
    };
  }
}

/** What a probe reports back: a verdict code plus an operator-only detail. */
export interface ProbeResult {
  ok: boolean;
  code: AuthVerificationCode;
  /**
   * Free-form diagnostic (a bounded tail of the CLI's own output). Returned to
   * the MANAGER who pressed 验证 and never written to disk or served by GET —
   * probe output is attacker-influenced and could echo a credential.
   */
  detail?: string;
  /**
   * The probe itself changed the credential file (Codex refreshing its
   * login), as fingerprints of the file before and after. Lets the caller
   * keep the verdict when the only change on disk is this one.
   */
  refreshed?: { from: string; to: string };
}

export interface AuthSourceVerifier {
  /** Verify the selected system credential row. */
  checkCredential: (credentialId: string) => Promise<VerifyOutcome>;
}

/** The verify response: persisted verdict + the manager-only detail. */
export interface VerifyOutcome {
  verified: AuthSourceVerification;
  detail?: string;
}

/**
 * Verifies the credential row the agent's system route CURRENTLY resolves to —
 * the same binding the overview reports, so the button can never probe
 * something other than what the card shows.
 */
export async function verifyAuthSource(input: {
  agent: AuthConfigurableAgent;
  verifier: AuthSourceVerifier;
  /** The system-layer credential routes, as the overview reads them. */
  systemCredentialRoutes?: () => Promise<Partial<Record<AuthConfigurableAgent, SystemCredentialRoute>>>;
}): Promise<VerifyOutcome> {
  const systemRoute = (await readSystemCredentialRoutes(input.systemCredentialRoutes))[input.agent];
  if (!systemRoute) throw new ProviderAuthError(409, "请先为此 Runner 绑定可用的系统凭证");
  return input.verifier.checkCredential(systemRoute.credentialId);
}

/** Wall-clock cap for one native probe; the container is killed on expiry. */
export const AUTH_VERIFY_TIMEOUT_MS = 60_000;

/**
 * D4 read model for the task detail, re-exported from the shared package so
 * server and console agree by construction.
 */
export type { TaskAuthSource };

/**
 * The auth source a task ACTUALLY ran on.
 *
 * Only tasks carrying a `providerResolved` launch record produce a fact. Tasks
 * that predate the write-back (or never launched) deliberately return
 * `undefined` rather than borrowing today's global selection: the console
 * states this as a fact about the run, and the current selection is not
 * evidence about a run that happened before it was set.
 *
 * For the same reason `nativeMethod` comes from the RECORD, never from the
 * current credential store — reading it live made a task that ran on an API
 * key retroactively claim OAuth the moment an operator switched methods.
 * Records written before the field existed simply omit the method.
 *
 * `options.preferenceDisabled` is the deployment-level answer to "would a
 * configured layer have been applied at all", computed by the caller because
 * it depends on live deployment state rather than on this task's record. It
 * only rides along when the record itself carries no `preference`: a run that
 * DID resolve from a layer needs no explanation.
 */
export function taskAuthSource(
  task: { agent: string; payload: unknown },
  options?: { preferenceDisabled?: boolean },
): TaskAuthSource | undefined {
  const recorded = providerResolvedFromTask(task);
  if (!recorded) {
    return undefined;
  }
  const preference = recorded.preference
    ? { preference: recorded.preference }
    : options?.preferenceDisabled ? { preferenceDisabled: true } : {};
  // Agents outside the legacy codex/claude pair have no built-in Copilot
  // fallback model, but their recorded provider is still a launch-time fact.
  if (task.agent !== "codex" && task.agent !== "claude") {
    return {
      actual: recorded.actual,
      ...(recorded.requested ? { requested: recorded.requested } : {}),
      ...(recorded.degradedReason ? { degradedReason: recorded.degradedReason } : {}),
      ...(recorded.model ? { model: recorded.model } : {}),
      ...(recorded.actual === "default" && recorded.nativeMethod ? { nativeMethod: recorded.nativeMethod } : {}),
      // Attribution is independent of provider routing, so both branches carry
      // it; the record is the launch-time fact, never re-read from the store.
      ...(recorded.credentialId ? { credentialId: recorded.credentialId } : {}),
      ...(recorded.ownerUsername ? { ownerUsername: recorded.ownerUsername } : {}),
      ...(recorded.label ? { label: recorded.label } : {}),
      ...(recorded.source ? { source: recorded.source } : {}),
      ...preference,
    };
  }
  const agent: AuthConfigurableAgent = task.agent;
  return {
    actual: recorded.actual,
    ...(recorded.gateway === "codex-apikey" ? { gateway: recorded.gateway } : {}),
    ...(recorded.requested ? { requested: recorded.requested } : {}),
    ...(recorded.degradedReason ? { degradedReason: recorded.degradedReason } : {}),
    // The recorded model is the fact about THIS run; the built-in default is
    // only a fallback for records written before the mapping was configurable.
    ...(recorded.actual === "copilot"
      ? { model: recorded.model ?? copilotPrimaryModel(agent) }
      : recorded.model ? { model: recorded.model } : {}),
    ...(recorded.actual === "default" && recorded.nativeMethod
      ? { nativeMethod: recorded.nativeMethod }
      : {}),
    // Attribution is independent of provider routing, so both branches carry
    // it; the record is the launch-time fact, never re-read from the store.
    ...(recorded.credentialId ? { credentialId: recorded.credentialId } : {}),
    ...(recorded.ownerUsername ? { ownerUsername: recorded.ownerUsername } : {}),
    ...(recorded.label ? { label: recorded.label } : {}),
    ...(recorded.source ? { source: recorded.source } : {}),
    ...preference,
  };
}
