import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import { addonLoginMethods, CodingAgentAddons } from "../../coding-agent-addons.ts";
import { CredentialQuotaInfo } from "./CredentialQuotaInfo.tsx";
import { KeyRound, MoreHorizontal, Plus } from "lucide-react";
import { reportIssueUrl } from "../../task-diagnostics.ts";
import { useCallback, useContext, useEffect, useRef, useState, type Dispatch, type Ref, type SetStateAction, type SyntheticEvent } from "react";
import { InlineNotice } from "../ui/inline-notice.tsx";
import { GuideButton, useGuide } from "../onboarding/Guide.tsx";
import { AuthorizationGuide, FormGuide, PersonalGuide, RowGuide, suggestedCredential } from "../onboarding/CredentialGuide.tsx";

import {
  ApiError,
  CodedApiError,
  cancelMyCopilotDeviceFlow,
  createCredential,
  deleteCredential,
  fetchCustomProviderModels,
  fetchMyCredentials,
  pollMyCopilotDeviceFlow,
  readInteractiveLogin,
  startInteractiveLogin,
  startMyCopilotDeviceFlow,
  updateCredential,
  verifyCredential,
  type CopilotCredentialDeviceFlow,
  type CredentialView,
  type CredentialMethod,
  type CustomProviderProtocol,
  type InteractiveLoginView,
} from "../../api.ts";
import { CredentialAuditDrawer } from "./CredentialAuditDrawer.tsx";
import { InteractiveLoginDialog } from "./InteractiveLoginDialog.tsx";

type CredentialAgent = AgentName;
type CreateMethod = "apikey" | "oauth";
type CredentialSource = "pasted" | "interactive" | "copilot" | "custom";
type CredentialNotice = { tone: "ok" | "warn" | "err"; text: string; pausedSessionId?: string };

/** `interactive` writes oauth material in a login container; Copilot uses GitHub device flow. */
type DialogKind = "apikey" | "oauth" | "interactive" | "copilot" | "custom";

export function dialogKindOf(state: Pick<CredentialDialogState, "method" | "source">): DialogKind {
  return state.source === "interactive" || state.source === "copilot" || state.source === "custom" ? state.source : state.method;
}

export function withDialogKind(state: CredentialDialogState, kind: DialogKind): CredentialDialogState {
  const next = state.source === "custom" && kind !== "custom"
    ? { ...state, value: "", baseUrl: "", providerTest: undefined, providerCatalog: undefined, models: [], error: null }
    : state;
  if (kind === "interactive") return { ...next, method: "oauth", source: "interactive", value: "" };
  if (kind === "copilot") return { ...next, method: "oauth", source: "copilot", value: "" };
  if (kind === "custom") return { ...next, source: "custom", value: "", providerTest: undefined, providerCatalog: undefined, models: [], error: null };
  return { ...next, method: kind, source: "pasted" };
}

export const AGENT_LABEL: Record<CredentialAgent, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "opencode",
};

export const METHOD_LABEL: Record<CredentialMethod, string> = {
  apikey: "API Key",
  oauth: "登录产物 JSON",
  copilot: "GitHub Copilot",
  openai_responses: "OpenAI Responses",
  openai_chat: "OpenAI Chat Completions",
  anthropic_messages: "Anthropic Messages",
  openai_chat_as_anthropic: "OpenAI Chat（桥接为 Claude 兼容）",
};

type CredentialGroup = CredentialAgent | "copilot" | "custom";
const GROUP_ORDER: readonly CredentialGroup[] = ["codex", "claude", "opencode", "copilot", "custom"];

/**
 * Bucketing and its order, as a function rather than a `filter` inlined in the
 * JSX: the copilot bucket must stay last and empty buckets must not render a
 * heading, and both are behaviour worth a test that survives a reformat.
 */
export function groupCredentials(
  rows: readonly CredentialView[],
): Array<{ agent: CredentialGroup; rows: CredentialView[] }> {
  const addons = new Set(rows.map(row => row.agent).filter(isCodingAgentAddon));
  return [...GROUP_ORDER, ...addons].map((agent) => ({
    agent,
    rows: rows.filter((row) => row.agent === agent
      || (agent === "copilot" && row.method === "copilot")
      || (agent === "custom" && row.method !== "copilot" && row.agent === undefined)),
  })).filter((group) => group.rows.length > 0);
}

/**
 * Three distinct grounds, one answer. `disabledReason` means the row is dead;
 * `readOnlyMigrated` means the material was imported and the probe has nothing
 * to authenticate with; `copilotPending` means the GitHub授权 never finished,
 * so there is no token to test. Either way the button must not offer a verdict.
 *
 * `migration_pending_cutover` does NOT block:
 * the startup migration sets it to keep the deployment-level copilot row out of
 * credential resolution, not because the secret is dead. The server agrees
 * (`blocksVerification`, credential-verify.ts) — whether the deployment's
 * GitHub token still works is exactly what an admin needs to be able to ask.
 * `ax_backend_stopped_without_auth_sync` does not block a local `oauth` /
 * `apikey` row either: the AX sandbox stopped before the login could be synced
 * back, and only a passing probe re-enables it (same rule on the server).
 *
 * The `readOnlyMigrated` branch stays dormant: the migration row carries its own
 * ciphertext, so the flag needs a genuinely material-less deployment-level
 * copilot row (P4-3). If P4-3 does not mint one, delete the branch.
 */
export function verifyBlockReason(credential: CredentialView): string | undefined {
  if (credential.disabledReason && credential.disabledReason !== "migration_pending_cutover"
    && !(credential.disabledReason === "ax_backend_stopped_without_auth_sync" && credential.agent
      && (credential.method === "oauth" || credential.method === "apikey"))) {
    return "凭证已失效，无法验证";
  }
  if (credential.copilotPending) return "尚未完成 GitHub 授权，无法验证";
  if (credential.readOnlyMigrated) return "由迁移导入，不支持自助验证";
  return undefined;
}

/**
 * Why this row cannot be logged in interactively (#82 P2-9), or undefined when
 * it can. A login container runs the agent's own CLI against its credential
 * directory: an API key was pasted rather than logged in, and a copilot row has
 * no agent directory at all, so neither has a flow to run.
 */
export function interactiveLoginBlockReason(credential: CredentialView): string | undefined {
  // The AX sandbox stopped before the login could be synced back; logging in
  // again is a recovery path (same rule as `requireLoginableAgent` on the server).
  if (credential.disabledReason && credential.disabledReason !== "ax_backend_stopped_without_auth_sync") return "该凭证已被禁用";
  if (credential.readOnlyMigrated) return "迁移产生的凭证不支持交互登录";
  if (credential.interactiveLoginBlocked) return "该凭证通过 JSON 导入，请新建凭证进行交互授权";
  if (credential.method !== "oauth" || !credential.agent) return "仅 OAuth 凭证支持交互登录";
  return undefined;
}

/** The same error vocabulary as 验证, for the login-start call. */
export function interactiveLoginErrorMessage(error: unknown): string {
  const code = error instanceof CodedApiError ? error.code : undefined;
  if (isSessionExpired(error)) return SESSION_EXPIRED_TEXT;
  if (code === "login_in_progress") return "该凭证已有正在进行的登录会话";
  if (code === "credentials_root_host_unset") return "本部署未配置 CREDENTIALS_ROOT_HOST，无法启动登录容器";
  if (error instanceof CodedApiError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * DELETE normally waits for verification. A detached login can still be
 * winding down, or another tab may already have started a different attempt.
 */
async function readLoginVerdict(id: string, sessionId: string): Promise<InteractiveLoginView["verified"]> {
  for (let attempt = 0; attempt < LOGIN_VERDICT_POLL_ATTEMPTS; attempt += 1) {
    try {
      const session = await readInteractiveLogin(id);
      if (session && session.sessionId !== sessionId) return undefined;
      if (session?.verified) return session.verified;
      if (session === undefined && attempt > 0) return undefined;
    } catch {
      return undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, LOGIN_VERDICT_POLL_INTERVAL_MS));
  }
  return undefined;
}

const LOGIN_VERDICT_POLL_ATTEMPTS = 5;
const LOGIN_VERDICT_POLL_INTERVAL_MS = 1_000;

/** Labels minted by the startup migration (`migrationLabelFor` + `MIGRATED_COPILOT_LABEL`). */
const MIGRATED_LABEL_PATTERN = /^migrated-(codex|claude|opencode|copilot)$/;

/** The deployment-level Copilot row; reserved server-side, so the match is exact. */
const MIGRATED_COPILOT_LABEL = "migrated-copilot";


const LABEL_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * opencode has no API-key entry: its credentials are per provider, so a single key
 * field has no target.
 */
/** Mirrors the server's DEFAULT_LOGIN_COMMANDS (interactive-login-command.ts); display only. */
const INTERACTIVE_LOGIN_HINT: Record<CredentialAgent, string> = {
  codex: "codex login --device-auth",
  claude: "claude setup-token",
  opencode: "opencode auth login",
};

/**
 * Why 交互式登录 cannot CREATE a credential for this agent, or undefined when
 * it can. Claude's `setup-token` prints a long-lived token to the terminal and
 * writes no `.credentials.json`, so a row created empty would stay empty; the
 * pasted-JSON path is the working route for Claude until the CLI grows a
 * file-writing device flow.
 */
export function interactiveCreateBlockReason(agent: CredentialAgent): string | undefined {
  if (agent === "claude") return "Claude Code 的 setup-token 只在终端输出令牌、不写入凭证文件，请改用「登录产物 JSON」粘贴 ~/.claude/.credentials.json";
  return undefined;
}

const VALUE_PLACEHOLDER: Record<CredentialAgent, Partial<Record<CreateMethod, string>>> = {
  "addon-agy": { apikey: "粘贴 Google AI Studio 的 Gemini API Key" },
  codex: {
    apikey: "sk-••••••••••••••••",
    oauth: '粘贴 ~/.codex/auth.json 内容，如 {"tokens":{"access_token":"…"}}',
  },
  claude: {
    apikey: "sk-ant-••••••••••••••••",
    oauth: '粘贴 ~/.claude/.credentials.json 内容，如 {"claudeAiOauth":{"accessToken":"…"}}',
  },
  opencode: {
    apikey: "",
    oauth: '粘贴 ~/.local/share/opencode/auth.json 内容，如 {"anthropic":{"type":"api","key":"sk-ant-…"}}',
  },
};

const EMPTY_TEXT = "你还没有凭证";

/**
 * Label rules restated from the server's `parseCreateBody`: trim first, then
 * test. Validating the untrimmed value would reject " abc " here while the
 * server accepts it — the user reads "名称只能是…" and cannot see the space.
 */
export function credentialLabelError(label: string, existing: readonly string[]): string | null {
  const trimmed = label.trim();
  if (!trimmed) return "请填写名称";
  if (!LABEL_PATTERN.test(trimmed)) return "名称只能是 1-32 位字母、数字、下划线或短横线";
  if (MIGRATED_LABEL_PATTERN.test(trimmed)) return "该名称为系统迁移保留，请换一个";
  if (existing.some((item) => item.trim() === trimmed)) return "该名称已被占用";
  return null;
}

export function credentialValueError(method: CreateMethod, value: string, source: CredentialSource = "pasted", agent?: AgentName): string | null {
  if (source === "interactive" || source === "copilot") return null;
  if (!value.trim()) return "凭证内容不能为空";
  if (method === "apikey") {
    // Same shape as the server's assertBareSecret (credential-storage.ts). A key
    // pasted with a trailing newline or wrapping quotes fails there *inside* the
    // create try-block, so the compensation path turns it into a flat 500
    // storage_write_failed「凭证写入失败，请稍后重试」— which never hints that the
    // problem is the newline, and retrying cannot help.
    const trimmed = value.trim();
    if (/[\s"\\]/.test(trimmed) || [...trimmed].some((char) => char.charCodeAt(0) < 0x20)) {
      return "API Key 不能包含空格、引号或换行（从终端或密码管理器复制时请去掉首尾空白与引号）";
    }
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return "内容不是合法 JSON";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "内容必须是 JSON 对象";
  if (isCodingAgentAddon(agent) && (!Object.keys(parsed).length ||
      Object.values(parsed).some(item => typeof item !== "string" || !item.trim()))) {
    return "addon 凭证至少需要一个字段，每个值都必须是非空字符串";
  }
  return null;
}

function canContinueCopilot(credential: CredentialView) {
  return credential.copilotPending && (!credential.disabledReason || credential.disabledReason === "copilot_pending");
}

/** Five mutually exclusive states; the order is the semantics. */
export function credentialStatus(credential: CredentialView): { tone: "off" | "ok" | "warn" | "unset"; text: string } {
  // Ahead of `disabledReason`: a pending row carries `copilot_pending` there,
  // and rendering it as 已失效 would send the user off to delete a flow they
  // can still finish.
  if (canContinueCopilot(credential)) {
    return {
      tone: "warn",
      text: credential.copilotPendingExpired ? "授权已超时，可重新授权" : "待完成 GitHub 授权",
    };
  }
  if (credential.disabledReason) return { tone: "off", text: credential.disabledReasonText ?? disabledReasonText(credential.disabledReason) };
  if (credential.verifiedOk === undefined) return { tone: "unset", text: "未验证" };
  if (credential.verifiedOk) return { tone: "ok", text: "已验证可用" };
  // The server already resolved the code to text; indexing a local table would
  // render blank for any historical code the console does not know.
  return { tone: "warn", text: credential.verificationText ?? "上次验证未通过" };
}

/**
 * Only `migration_owner_missing` has a writer today; the rest are reserved for
 * later tasks so this table will not need a change when they start appearing.
 */
export function disabledReasonText(reason: string): string {
  switch (reason) {
    case "ax_backend_stopped_without_auth_sync":
      return "沙箱已停止，认证同步未确认；请验证或重新登录";
    case "migration_owner_missing":
      return "迁移时未找到归属用户";
    case "migration_pending_cutover":
      // Registered by the startup migration but deliberately not yet part of
      // credential resolution — not a failure, so it must not read as one.
      return "已登记，待启用";
    case "owner_blocked":
      return "归属用户已被封禁";
    case "owner_deleted":
      return "归属用户已注销";
    case "manual":
      return "已手动禁用";
    case "copilot_pending":
      return "待完成 GitHub 授权";
    default:
      return `已失效（${reason}）`;
  }
}

/**
 * The app-wide `/api/**` preHandler answers an expired GitLab session with a
 * bare English 401 and no `code`. Every path in this section funnels through
 * here so that string never reaches a Chinese screen, and so the caller can
 * offer re-login instead of a 「重试」 that can only 401 again.
 */
export function isSessionExpired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export const SESSION_EXPIRED_TEXT = "GitLab 登录已失效，请重新登录后再试";

/** List-load failures, in Chinese. */
export function listErrorMessage(error: unknown): string {
  if (isSessionExpired(error)) return SESSION_EXPIRED_TEXT;
  if (error instanceof ApiError && error.status >= 500) return "服务端暂时不可用，请稍后重试";
  return "加载凭证列表失败，请稍后重试";
}

/**
 * Create failures. The route's own rejections (`invalid_label`,
 * `unsupported_method`, `storage_write_failed`, …) are authored in Chinese
 * server-side and are the only actionable diagnosis the user gets, so they are
 * passed through; anything without a `code` is infrastructure and gets a
 * sentence of ours rather than whatever English the layer above produced.
 */
export function createErrorMessage(error: unknown): string {
  if (isSessionExpired(error)) return SESSION_EXPIRED_TEXT;
  const code = error instanceof CodedApiError ? error.code : undefined;
  if (code && error instanceof CodedApiError) return error.message;
  if (error instanceof ApiError && error.status >= 500) return "服务端暂时不可用，请稍后重试";
  return "创建凭证失败，请稍后重试";
}

/**
 * A refused or unavailable probe is not a verdict. Saying "验证未通过" when the
 * deployment has no runner sends the user off to replace a key that was fine.
 */
export function verifyErrorMessage(error: unknown): string {
  const code = error instanceof CodedApiError ? error.code : undefined;
  if (isSessionExpired(error)) return SESSION_EXPIRED_TEXT;
  if (code === "runner_unavailable") return "此部署未启用容器 Runner，无法验证。凭证状态未改变。";
  if (code === "credential_disabled") return "该凭证已被禁用，无法验证";
  if (code === "credential_not_verifiable") return "该凭证不支持自助验证（由迁移导入）";
  if (error instanceof CodedApiError && error.status === 404) return "该凭证已不存在，列表已刷新";
  return error instanceof Error ? error.message : String(error);
}

/**
 * Copilot device-flow failures. `encryption_key_missing` is a deployment fault
 * the user cannot fix by retrying, so it is called out rather than folded into
 * a generic "连接失败"; the server authors it in Chinese and it is passed
 * through, like every other coded rejection on this surface.
 */
export function copilotFlowErrorMessage(error: unknown): string {
  if (isSessionExpired(error)) return SESSION_EXPIRED_TEXT;
  if (error instanceof CodedApiError) return error.message;
  if (error instanceof ApiError && error.status >= 500) return "服务端暂时不可用，请稍后重试";
  return "连接 GitHub Copilot 失败，请稍后重试";
}

/**
 * Delete failures, in Chinese. The caller handles 404 separately (it is a
 * success in disguise); everything else must still not reach the screen as the
 * server's English fallback string.
 */
export function deleteErrorMessage(error: unknown): string {
  if (isSessionExpired(error)) return SESSION_EXPIRED_TEXT;
  // No `credential_forbidden` branch: createCredentialOwnerGate answers both
  // "not yours" and "does not exist" with the same bare 404, on purpose (it
  // must not be usable to probe for a credential's existence). If P1-13 ever
  // lets an admin delete someone else's row, that is where a new code appears.
  if (error instanceof CodedApiError && error.status === 404) return "该凭证已不存在，列表已刷新";
  if (error instanceof ApiError && error.status >= 500) return "服务端删除失败，请稍后重试";
  return "删除失败，请稍后重试";
}

/** 「测试并获取模型」成功文案：中文协议名，不展示 profile id。 */
export function catalogTestSuccessText(method: CustomProviderProtocol, modelCount: number): string {
  const suffix = `，获取到 ${modelCount} 个模型`;
  if (method === "anthropic_messages") {
    return `已按 Anthropic Messages 连接（Claude 兼容；不转换 OpenAI 协议）${suffix}`;
  }
  if (method === "openai_chat") {
    return `已按 OpenAI Chat Completions 连接（OpenAI 兼容）${suffix}`;
  }
  if (method === "openai_chat_as_anthropic") {
    return `已按 OpenAI Chat Completions 连接（桥接为 Claude 兼容；服务端转换协议）${suffix}`;
  }
  return `已按 OpenAI Responses 连接（OpenAI 兼容）${suffix}`;
}

export interface CredentialDialogState {
  agent: CredentialAgent;
  method: CreateMethod;
  /** `interactive`: no pasted material; the row is created empty and logged in via container. */
  source: CredentialSource;
  label: string;
  /** The only place the plaintext secret lives. */
  value: string;
  providerProtocol?: CustomProviderProtocol;
  baseUrl?: string;
  providerTest?: { state: "testing" | "ok" | "error"; text: string };
  /** Set alongside `providerTest.state === "ok"`, for the model picker's suggestion list. */
  providerCatalog?: Array<{ id: string; name?: string }>;
  /**
   * OpenCode-only multi-model profile: extra model ids to publish alongside
   * whichever model a launch actually picks. Ignored for codex/claude.
   * Optional so hand-built states elsewhere (tests, older call sites) keep
   * compiling; every read defaults an absent value to empty.
   */
  models?: Array<{ id: string; name?: string }>;
  submitting: boolean;
  error: string | null;
}

export function credentialDialogInitialState(): CredentialDialogState {
  return {
    agent: "codex",
    method: "apikey",
    source: "pasted",
    label: "",
    value: "",
    providerProtocol: "openai_responses",
    baseUrl: "",
    models: [],
    submitting: false,
    error: null,
  };
}

/**
 * Every close path goes through here so "closing clears the secret" is one
 * function with one test, rather than a `setValue("")` that can be forgotten
 * in any of the four close handlers without a single test failing.
 */
export function credentialDialogReset(_state: CredentialDialogState): CredentialDialogState {
  return credentialDialogInitialState();
}

export function credentialDialogCanClose(state: Pick<CredentialDialogState, "submitting">): boolean {
  return !state.submitting;
}

export function withVerifying(busy: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(busy);
  next.add(id);
  return next;
}

export function withoutVerifying(busy: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(busy);
  next.delete(id);
  return next;
}

/**
 * `detail` is the only actionable diagnosis on this path and the server never
 * stores it, so it survives the reload that follows a verify. Passing
 * `undefined` clears the entry instead of leaving a key that renders an empty
 * block.
 */
export function withProbeDetail(
  map: Readonly<Record<string, string>>,
  id: string,
  detail: string | undefined,
): Record<string, string> {
  if (detail === undefined) return withoutProbeDetail(map, id);
  return { ...map, [id]: detail };
}

export function withoutProbeDetail(map: Readonly<Record<string, string>>, id: string): Record<string, string> {
  const next = { ...map };
  delete next[id];
  return next;
}

const credentialTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function formatCredentialDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return `今天 ${credentialTime.format(date)}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() === today.getFullYear() ? `${month}-${day}` : `${date.getFullYear()}-${month}-${day}`;
}

export function MyCredentialsSection({
  canWrite = true,
  gitlabUsername,
  focusCredentialId,
  onUnauthorized,
}: {
  canWrite?: boolean;
  gitlabUsername?: string;
  focusCredentialId?: string;
  /**
   * Hands an expired session back to `App.handleUnauthorized`, which is what
   * returns the whole console to the login screen. Without it this section
   * would be the one place that swallows a 401 and offers a 「重试」 that can
   * only 401 again.
   */
  onUnauthorized?: (error: unknown) => void;
}) {
  const [credentials, setCredentials] = useState<CredentialView[]>([]);
  const guide = useGuide();
  const addons = useContext(CodingAgentAddons);
  const [focusedCredential, setFocusedCredential] = useState<string>();
  const requestedRow = useRef<HTMLDivElement>(null);
  const [listState, setListState] = useState<"loading" | "error" | "loaded">("loading");
  const [listError, setListError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [oauthMissing, setOauthMissing] = useState(false);
  // The form state outlives the dialog, so closing it must actively clear the
  // secret rather than rely on unmounting; `credentialDialogReset` is that one
  // place, and it is what the tests assert.
  const [dialog, setDialog] = useState<CredentialDialogState>(credentialDialogInitialState);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<CredentialView | null>(null);
  const [reserveEditing, setReserveEditing] = useState<CredentialView | null>(null);
  const [auditRow, setAuditRow] = useState<CredentialView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [verifying, setVerifying] = useState<ReadonlySet<string>>(new Set());
  const [rowNotice, setRowNotice] = useState<Record<string, CredentialNotice>>({});
  const [probeDetail, setProbeDetail] = useState<Record<string, string>>({});
  const [loginStarting, setLoginStarting] = useState<ReadonlySet<string>>(new Set());
  const [login, setLogin] = useState<{ credential: CredentialView; session: InteractiveLoginView } | null>(null);
  // The whole Copilot flow: null when no connect is in progress. `flow` is
  // absent only during the opening request.
  const [copilot, setCopilot] = useState<
    { flow?: CopilotCredentialDeviceFlow; error: string | null; done: boolean } | null
  >(null);
  // A late poll from a closed dialog must never take over the next one.
  const copilotAttempt = useRef(0);
  useEffect(() => () => { copilotAttempt.current += 1; }, []);

  const reportUnauthorized = useCallback(
    (error: unknown) => {
      if (!isSessionExpired(error)) return false;
      setSessionExpired(true);
      onUnauthorized?.(error);
      return true;
    },
    [onUnauthorized],
  );

  const reload = useCallback(async () => {
    try {
      const rows = await fetchMyCredentials();
      setCredentials(rows);
      // Refreshing the page loses the dialog. A resume click must still refer to the same attempt.
      setRowNotice((current) => {
        const notices = { ...current };
        for (const { id, resumeLoginId } of rows) {
          if (resumeLoginId && !notices[id]) {
            notices[id] = { tone: "ok", text: "登录尚未完成，请点「继续原登录」返回终端。", pausedSessionId: resumeLoginId };
          }
        }
        return notices;
      });
      setListState("loaded");
      setListError(null);
      setSessionExpired(false);
    } catch (error) {
      // The previous list stays on screen: a failed refresh must not read as
      // "your credentials are gone".
      if (error instanceof CodedApiError && error.code === "oauth_required") {
        setOauthMissing(true);
        setListState("error");
        return;
      }
      reportUnauthorized(error);
      setListError(listErrorMessage(error));
      setListState("error");
    }
  }, [reportUnauthorized]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // A project link targets only its original credential. The guide may suggest
  // alternatives, but a removed binding must never focus a different account.
  useEffect(() => {
    if (listState === "loaded" && focusCredentialId) requestedRow.current?.focus();
  }, [listState, focusCredentialId]);

  const closeDialog = useCallback(() => {
    setDialog(credentialDialogReset);
    setDialogOpen(false);
  }, []);

  const openDialog = () => {
    if (guide) {
      const agent = guide.agent ?? "codex";
      const method = isCodingAgentAddon(agent) ? addonLoginMethods(addons.find(item => item.id === agent))[0]
        : interactiveCreateBlockReason(agent) ? "apikey" : "interactive";
      if (!method) {
        setDialog({ ...credentialDialogInitialState(), agent });
        setDialogOpen(true);
        return;
      }
      setDialog(withDialogKind({ ...credentialDialogInitialState(), agent }, method === "json" ? "oauth" : method));
    } else setDialog(credentialDialogReset);
    setDialogOpen(true);
  };

  // The pending row exists from the first request. Even cancellation needs a list refresh.
  const closeCopilot = useCallback(async () => {
    copilotAttempt.current += 1;
    setCopilot(null);
    if (copilot?.flow && !copilot.done) {
      await cancelMyCopilotDeviceFlow(copilot.flow).catch(reportUnauthorized);
    }
    void reload();
  }, [copilot, reload, reportUnauthorized]);

  /**
   * Opens the flow and then polls at GitHub's own interval until the user
   * authorizes, the code expires or the dialog closes. RFC 8628's `slow_down`
   * adds 5 seconds permanently, which the server relays verbatim.
   */
  const startCopilot = useCallback(async (target: Parameters<typeof startMyCopilotDeviceFlow>[0]) => {
    const attempt = ++copilotAttempt.current;
    setCopilot({ error: null, done: false });
    let flow: CopilotCredentialDeviceFlow;
    try {
      flow = await startMyCopilotDeviceFlow(target);
    } catch (error) {
      if (copilotAttempt.current !== attempt) return;
      reportUnauthorized(error);
      setCopilot({ error: copilotFlowErrorMessage(error), done: false });
      return;
    }
    if (copilotAttempt.current !== attempt) {
      await cancelMyCopilotDeviceFlow(flow).catch(reportUnauthorized);
      await reload();
      return;
    }
    setCopilot({ flow, error: null, done: false });
    setFocusedCredential(flow.credentialId);
    await reload();
    let intervalMs = flow.intervalSeconds * 1000;
    const deadline = Date.now() + flow.expiresInSeconds * 1000;
    while (copilotAttempt.current === attempt) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      if (copilotAttempt.current !== attempt) return;
      if (Date.now() > deadline) {
        setCopilot({ flow, error: "授权码已过期，请重新发起连接", done: false });
        return;
      }
      try {
        const result = await pollMyCopilotDeviceFlow(flow.credentialId, flow.deviceCode);
        if (copilotAttempt.current !== attempt) return;
        if (!result.pending) {
          setCopilot({ flow, error: null, done: true });
          await reload();
          return;
        }
        if (result.slowDown) intervalMs += 5000;
      } catch (error) {
        if (copilotAttempt.current !== attempt) return;
        reportUnauthorized(error);
        setCopilot({ flow, error: copilotFlowErrorMessage(error), done: false });
        await reload();
        return;
      }
    }
  }, [reload, reportUnauthorized]);

  if (oauthMissing) {
    return (
      <section className="settings-section cred-section" data-testid="my-credentials">
        {guide && <PersonalGuide canWrite={false} unavailable open={openDialog} />}
        <div className="settings-label">
          <h3>我的凭证</h3>
        </div>
        <div className="settings-card">
          <p className="notice warning">本部署未启用 GitLab OAuth，个人凭证管理不可用。</p>
        </div>
      </section>
    );
  }

  // Deliberately "已验证", not "可用": resolveCredentialForTask filters candidates
  // on disabledReason alone and never on verifiedOk, so an unverified credential
  // is still selected at runtime. Calling this count "可用" would send the reader
  // to investigate a problem that does not exist.
  const verified = credentials.filter((row) => !row.disabledReason && row.verifiedOk === true).length;
  const existingLabels = credentials.map((row) => row.label);

  const runVerify = async (credential: CredentialView) => {
    setFocusedCredential(credential.id);
    setVerifying((busy) => withVerifying(busy, credential.id));
    // Clear the previous diagnosis first, so a new verdict is never paired
    // with a stale probe output.
    setProbeDetail((map) => withoutProbeDetail(map, credential.id));
    setRowNotice((map) => ({ ...map, [credential.id]: { tone: "ok", text: "验证中…" } }));
    try {
      const result = await verifyCredential(credential.id);
      setProbeDetail((map) => withProbeDetail(map, credential.id, result.detail));
      setRowNotice((map) => ({
        ...map,
        [credential.id]: {
          tone: result.verified.ok ? "ok" : "warn",
          text: result.verified.message || (result.verified.ok ? "已验证可用" : "上次验证未通过"),
        },
      }));
      await reload();
    } catch (error) {
      const code = error instanceof CodedApiError ? error.code : undefined;
      reportUnauthorized(error);
      setRowNotice((map) => ({ ...map, [credential.id]: { tone: "err", text: verifyErrorMessage(error) } }));
      // runner_unavailable and not_verifiable changed nothing; reloading would
      // only make the untouched row flicker.
      if (code !== "runner_unavailable" && code !== "credential_not_verifiable") {
        if (code === "credential_disabled" || (error instanceof CodedApiError && error.status === 404)) {
          await reload();
        }
      }
    } finally {
      setVerifying((busy) => withoutVerifying(busy, credential.id));
    }
  };

  const detachLogin = useCallback((reason: "paused" | "elsewhere") => {
    if (!login) return;
    const { credential } = login;
    setLogin(null);
    setRowNotice((map) => ({
      ...map,
      [credential.id]: reason === "paused"
        ? { tone: "ok", text: "终端已断开，请在 30 秒内点「继续原登录」。", pausedSessionId: login.session.sessionId }
        : { tone: "err", text: "该凭证的登录会话已在其他页面打开，请在那个页面完成或放弃登录" },
    }));
  }, [login]);

  const finishInteractiveLogin = async (credential: CredentialView, session: InteractiveLoginView) => {
    setVerifying((busy) => withVerifying(busy, credential.id));
    setRowNotice((map) => ({
      ...map,
      [credential.id]: { tone: "ok", text: "登录会话已结束，正在刷新验证状态…" },
    }));
    const verdict = session.verified ?? await readLoginVerdict(credential.id, session.sessionId);
    await reload();
    setVerifying((busy) => withoutVerifying(busy, credential.id));
    setRowNotice((map) => ({
      ...map,
      [credential.id]: verdict
        ? { tone: verdict.ok || verdict.code === "login_abandoned" ? "ok" : "warn", text: verdict.message }
        : { tone: "warn", text: "登录会话已结束，但暂未取到验证结论，请手动点「验证」查看状态" },
    }));
  };

  const runInteractiveLogin = async (credential: CredentialView) => {
    setFocusedCredential(credential.id);
    // Marked pending before the request, so a double click cannot produce a
    // second 201; the server's own placeholder is what makes that guarantee.
    setLoginStarting((busy) => withVerifying(busy, credential.id));
    const pausedSessionId = rowNotice[credential.id]?.pausedSessionId;
    setRowNotice((map) => ({ ...map, [credential.id]: { tone: "ok", text: pausedSessionId ? "正在恢复登录…" : "正在启动登录容器…" } }));
    try {
      const session = await startInteractiveLogin(credential.id, pausedSessionId);
      if (session.status === "closed" || session.status === "verifying") {
        await finishInteractiveLogin(credential, session);
        return;
      }
      setLogin({ credential, session });
      setRowNotice((map) => {
        const { [credential.id]: _dropped, ...rest } = map;
        return rest;
      });
    } catch (error) {
      reportUnauthorized(error);
      const retry = pausedSessionId && (error instanceof TypeError || (error instanceof ApiError && error.status >= 500));
      setRowNotice((map) => ({ ...map, [credential.id]: retry
        ? { tone: "err", text: "暂时无法连接，请在网络恢复后重试「继续原登录」。", pausedSessionId }
        : { tone: "err", text: interactiveLoginErrorMessage(error) } }));
    } finally {
      setLoginStarting((busy) => withoutVerifying(busy, credential.id));
    }
  };

  const submitDialog = async (state: CredentialDialogState) => {
    const labelError = credentialLabelError(state.label, existingLabels);
    const valueError = state.source === "custom"
      ? !(state.baseUrl ?? "").trim() ? "请输入 Provider 端点" : !state.value.trim() ? "请输入 API Key" : null
      : credentialValueError(state.method, state.value, state.source, state.agent);
    if (labelError || valueError) {
      setDialog({ ...state, error: labelError ?? valueError });
      return;
    }
    if (state.source === "copilot") {
      closeDialog();
      await startCopilot({ label: state.label.trim() });
      return;
    }
    setDialog({ ...state, submitting: true, error: null });
    try {
      const created = await createCredential(state.source === "custom" ? {
        method: state.providerProtocol ?? "openai_responses",
        label: state.label.trim(),
        baseUrl: (state.baseUrl ?? "").trim(),
        apiKey: state.value.trim(),
        // openai_responses is codex-only (no opencode target), so models
        // never applies there — dropped defensively at submit time too, not
        // just hidden in the editor, in case stale state survived a protocol
        // switch that should have cleared it.
        ...(state.providerProtocol !== "openai_responses" && state.models && state.models.length > 0 ? { models: state.models } : {}),
      } : {
        agent: state.agent,
        method: state.method,
        label: state.label.trim(),
        value: state.source === "interactive" ? "" : state.method === "apikey" ? state.value.trim() : state.value,
        ...(state.source === "interactive" ? { source: "interactive" as const } : {}),
      });
      closeDialog();
      setFocusedCredential(created.id);
      await reload();
      // The empty row is only useful once logged in, so the container starts
      // straight away; a failed start leaves the row with its 交互登录 button.
      if (state.source === "interactive") await runInteractiveLogin(created);
    } catch (error) {
      reportUnauthorized(error);
      // A later reload error must not restore the draft after a successful save.
      setDialog(current => current.submitting ? {
        ...current, value: "", providerTest: undefined, providerCatalog: undefined, submitting: false,
        error: createErrorMessage(error) + (current.value ? "。凭证内容已清空，请重新填写。" : ""),
      } : current);
    }
  };

  const confirmDelete = async (credential: CredentialView) => {
    setDeleting(true);
    try {
      await deleteCredential(credential.id);
      setProbeDetail((map) => withoutProbeDetail(map, credential.id));
      setPendingDelete(null);
      await reload();
    } catch (error) {
      // A 404 means another tab already removed it — the goal is met. Reporting
      // the server's English "Credential not found" would read as a fault.
      if (error instanceof CodedApiError && error.status === 404) {
        setProbeDetail((map) => withoutProbeDetail(map, credential.id));
        setPendingDelete(null);
        await reload();
        return;
      }
      reportUnauthorized(error);
      setRowNotice((map) => ({
        ...map,
        [credential.id]: { tone: "err", text: deleteErrorMessage(error) },
      }));
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const showGuide = guide && !dialogOpen && !login && !copilot && !auditRow && !pendingDelete && !reserveEditing
    && !verifying.size && !loginStarting.size && listState !== "loading";
  const guidedRow = guide && showGuide && listState === "loaded" && canWrite
    ? suggestedCredential(credentials, guide.agent, focusedCredential ?? guide.credentialId, guide.verify) : undefined;

  return (
    <section className="settings-section cred-section" data-testid="my-credentials">
      {showGuide && !guidedRow && <PersonalGuide canWrite={canWrite} unavailable={listState === "error"} open={openDialog} />}
      <div className="settings-label cred-head">
        <h3>我的凭证</h3>
        <span className="cred-count">
          {credentials.length} 份凭证 · {verified} 份已验证
        </span>
        {canWrite ? <div className="cred-actions">
          <button
            className="btn btn-primary"
            data-testid="cred-new"
            onClick={openDialog}
            type="button"
          >
            <Plus aria-hidden="true" size={14} />新建凭证
          </button>
        </div> : (
          <a className="text-button cred-reauthorize" href="/api/auth/gitlab/start?returnTo=/settings/credentials">提升授权</a>
        )}
      </div>
      <div className="settings-card credential-list">
        {listState === "loading" ? <p className="cred-note" data-testid="cred-loading">加载中…</p> : null}
        {listState === "error" ? (
          <InlineNotice
            action={sessionExpired ? (
              // Retrying an expired session can only 401 again; the way out is
              // re-login, which App.handleUnauthorized performs on its own when
              // onUnauthorized is wired.
              <a className="btn" data-testid="cred-relogin" href="/api/auth/gitlab/start?returnTo=/settings/credentials">
                重新登录
              </a>
            ) : (
              <button className="btn" onClick={() => void reload()} type="button">
                重试
              </button>
            )}
            testId="cred-error"
            title="加载凭证列表失败"
            tone="error"
          >
            {listError ?? "请稍后重试"}
          </InlineNotice>
        ) : null}
        {listState === "loaded" && credentials.length === 0 ? (
          <p className="empty-hint" data-testid="cred-empty">{EMPTY_TEXT}{canWrite ? "，点「新建凭证」录入第一份。" : "。"}</p>
        ) : null}
        {credentials.length > 0 ? <div className="credential-columns" aria-hidden="true">
          <span>凭证</span><span>状态</span><span>绑定</span><span>操作</span>
        </div> : null}
        {groupCredentials(credentials).flatMap(({ rows }) => rows).map((row) => (
          <CredentialRow
            canWrite={canWrite}
            credential={row}
            focusRef={!guide && row.id === focusCredentialId ? requestedRow : undefined}
            guideNew={guidedRow === row ? openDialog : undefined}
            detail={probeDetail[row.id]}
            key={row.id}
            notice={rowNotice[row.id]}
            onAudit={() => setAuditRow(row)}
            onCompleteCopilot={() => void startCopilot({ credentialId: row.id })}
            onDelete={() => setPendingDelete(row)}
            onDismissDetail={() => setProbeDetail((map) => withoutProbeDetail(map, row.id))}
            onEditReserve={() => setReserveEditing(row)}
            loggingIn={loginStarting.has(row.id)}
            onInteractiveLogin={() => void runInteractiveLogin(row)}
            onVerify={() => void runVerify(row)}
            verifying={verifying.has(row.id)}
          />
        ))}
      </div>
      {dialogOpen ? (
        <CredentialDialog
          existingLabels={existingLabels}
          gitlabUsername={gitlabUsername}
          onClose={closeDialog}
          onSubmit={submitDialog}
          onChange={setDialog}
          state={dialog}
        />
      ) : null}
      {copilot ? <CopilotDeviceDialog onClose={closeCopilot} state={copilot} /> : null}
      {login ? (
        <InteractiveLoginDialog
          credential={login.credential}
          onClose={() => {
            setLogin(null);
            void finishInteractiveLogin(login.credential, login.session);
          }}
          onDetach={detachLogin}
          session={login.session}
        />
      ) : null}
      {login && <AuthorizationGuide device={false} />}
      {copilot && <AuthorizationGuide device />}
      {auditRow ? (
        <CredentialAuditDrawer
          bindingCount={auditRow.bindingCount}
          credentialId={auditRow.id}
          label={auditRow.label}
          onClose={() => setAuditRow(null)}
          onUnauthorized={reportUnauthorized}
        />
      ) : null}
      {pendingDelete ? (
        <DeleteCredentialDialog
          credential={pendingDelete}
          deleting={deleting}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete(pendingDelete)}
        />
      ) : null}
      {reserveEditing ? (
        <ReserveQuotaDialog
          credential={reserveEditing}
          onCancel={() => setReserveEditing(null)}
          onSaved={(updated) => {
            setCredentials((rows) => rows.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)));
            const parts = [
              updated.reserveQuotaPercent ? (updated.agent === "codex" ? `5h 保底 ${updated.reserveQuotaPercent}%` : `保底 ${updated.reserveQuotaPercent}%`) : undefined,
              updated.reserveQuotaWeeklyPercent ? `周保底 ${updated.reserveQuotaWeeklyPercent}%` : undefined,
            ].filter(Boolean);
            setRowNotice((map) => ({
              ...map,
              [updated.id]: {
                tone: "ok",
                text: parts.length > 0 ? `已设置${parts.join(" · ")}` : "已取消保底额度",
              },
            }));
            setReserveEditing(null);
          }}
          onUnauthorized={reportUnauthorized}
        />
      ) : null}
    </section>
  );
}

/**
 * Presentational on purpose: it takes the row and its transient UI state and
 * owns no state of its own, so the rendered markup — the status word, the
 * disabled buttons, the 验证中… label — can be asserted without a DOM.
 */
export function CredentialRow({
  canWrite = true,
  credential,
  focusRef,
  guideNew,
  detail,
  loggingIn = false,
  notice,
  verifying,
  onAudit,
  onCompleteCopilot,
  onDelete,
  onDismissDetail,
  onEditReserve,
  onInteractiveLogin,
  onVerify,
}: {
  canWrite?: boolean;
  credential: CredentialView;
  focusRef?: Ref<HTMLDivElement>;
  guideNew?: () => void;
  detail?: string;
  loggingIn?: boolean;
  notice?: CredentialNotice;
  verifying: boolean;
  onAudit?: () => void;
  onCompleteCopilot?: () => void;
  onDelete: () => void;
  onDismissDetail: () => void;
  onEditReserve?: () => void;
  onInteractiveLogin?: () => void;
  onVerify: () => void;
}) {
  const status = credentialStatus(credential);
  const blockReason = verifyBlockReason(credential);
  const addon = useContext(CodingAgentAddons).find(entry => entry.id === credential.agent);
  const loginBlockReason = isCodingAgentAddon(credential.agent) && !addonLoginMethods(addon).includes("interactive")
    ? "该 Agent 不支持交互登录" : interactiveLoginBlockReason(credential);
  const supportsReserve = ((credential.agent === "codex" && credential.method === "oauth") || credential.method === "copilot")
    && !credential.disabledReason && !credential.copilotPending && !credential.readOnlyMigrated;
  let primaryAction: "verify" | "login" | "copilot" | "audit" = "verify";
  if (!canWrite || blockReason) primaryAction = "audit";
  if (canWrite && onCompleteCopilot && canContinueCopilot(credential)) primaryAction = "copilot";
  if (canWrite && !verifying && !loginBlockReason && (loggingIn || notice?.pausedSessionId || credential.verifiedOk === false || credential.disabledReason)) {
    primaryAction = "login";
  }
  const actions = {
    copilot: primaryAction === "copilot" ? (
      <button key="copilot" className="btn" data-testid={`cred-complete-${credential.id}`} onClick={onCompleteCopilot} type="button">
        {credential.copilotPendingExpired ? "重新授权" : "完成授权"}
      </button>
    ) : null,
    verify: (
      <button key="verify"
        className="btn"
        data-testid={`cred-verify-${credential.id}`}
        disabled={verifying || blockReason !== undefined}
        onClick={onVerify}
        title={blockReason}
        type="button"
      >
        {verifying ? "验证中…" : "验证"}
      </button>
    ),
    login: (
      <button key="login"
        className="btn"
        data-testid={`cred-login-${credential.id}`}
        disabled={loggingIn || verifying || loginBlockReason !== undefined}
        onClick={onInteractiveLogin}
        title={loginBlockReason}
        type="button"
      >
        {loggingIn ? "启动中…" : notice?.pausedSessionId ? "继续原登录" : "交互登录"}
      </button>
    ),
    audit: (
      <button key="audit"
        className="btn cred-history"
        data-testid={`cred-audit-${credential.id}`}
        onClick={onAudit}
        type="button"
      >
        使用历史
      </button>
    ),
    reserve: (
      <button key="reserve"
        className="btn"
        data-testid={`cred-reserve-${credential.id}`}
        disabled={verifying}
        onClick={onEditReserve}
        type="button"
      >
        {credential.reserveQuotaPercent || credential.reserveQuotaWeeklyPercent
          ? `保底额度（${[
            credential.reserveQuotaPercent ? (credential.agent === "codex" ? `5h ${credential.reserveQuotaPercent}%` : `${credential.reserveQuotaPercent}%`) : undefined,
            credential.reserveQuotaWeeklyPercent ? `周 ${credential.reserveQuotaWeeklyPercent}%` : undefined,
          ].filter(Boolean).join(" / ")}）`
          : "保底额度"}
      </button>
    ),
    delete: (
      <button key="delete"
        className="btn btn-danger"
        data-testid={`cred-delete-${credential.id}`}
        // A verify in flight will reload the list on completion; deleting the
        // row underneath it would land that reload on a gone credential.
        disabled={verifying}
        onClick={onDelete}
        type="button"
      >
        删除
      </button>
    ),
  };
  return (
    <div
      className={`cred-row${status.tone === "off" ? " off" : ""}`}
      ref={focusRef}
      tabIndex={focusRef ? -1 : undefined}
      data-testid={`cred-row-${credential.id}`}
    >
      {guideNew && <RowGuide row={credential} primary={primaryAction} open={guideNew} />}
      <div className="cred-main">
        <span aria-hidden="true" className="credential-type-icon"><KeyRound size={14} /></span>
        <span className="credential-name-block">
          <strong className="cred-name">{credential.label}</strong>
          <CredentialQuotaInfo
            quota={credential.quota}
            reserveQuotaPercent={credential.reserveQuotaPercent}
            reserveQuotaWeeklyPercent={credential.reserveQuotaWeeklyPercent}
          />
          <span className="cred-sub">
            {credential.agent ? `${AGENT_LABEL[credential.agent] ?? credential.agent} · ` : ""}{METHOD_LABEL[credential.method]}
          </span>
        </span>
      </div>
      <div className="credential-state" aria-label="状态">
        <span className={`cred-status ${status.tone}`}>
          <span aria-hidden="true" className={`binding-dot ${status.tone === "unset" ? "" : status.tone}`} />
          {status.text}
        </span>
        <span className="cred-sub">
          {credential.verifiedAt ? "验证于" : "创建于"}{" "}
          <time dateTime={credential.verifiedAt ?? credential.createdAt} title={new Date(credential.verifiedAt ?? credential.createdAt).toLocaleString("zh-CN")}>
            {formatCredentialDate(credential.verifiedAt ?? credential.createdAt)}
          </time>
        </span>
      </div>
      <div className="credential-binding" aria-label="绑定">
        <span className={`binding-tag ${credential.bindingCount ? "bound" : "unbound"}`}>
          {credential.bindingCount ? `已绑定 ${credential.bindingCount} 处` : "未绑定"}
        </span>
        {credential.method === "copilot" || credential.agent === undefined
          ? <span className="cred-sub cred-map-needed">需模型映射</span>
          : null}
      </div>
      {notice ? (
        <p
          className={`cred-note ${notice.tone === "err" ? "err" : notice.tone}`}
          role={notice.tone === "err" ? "alert" : undefined}
        >
          {notice.text}
          {notice.tone === "err" ? (
            <> <a href={reportIssueUrl} rel="noreferrer" target="_blank">提交 GitHub Issue</a></>
          ) : null}
        </p>
      ) : null}
      {detail ? (
        <div className="cred-detail" data-testid={`cred-detail-${credential.id}`}>
          <pre>{detail}</pre>
          <button className="btn" onClick={onDismissDetail} type="button">
            关闭
          </button>
        </div>
      ) : null}
      <div className="cred-acts">
        {primaryAction === "verify" ? actions.audit : null}
        {actions[primaryAction]}
        {canWrite ? <details
          className="credential-row-menu"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("button:not(:disabled)")) event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }}
        >
          <summary aria-label={`${credential.label} 的更多操作`} className="icon-button">
            <MoreHorizontal aria-hidden="true" size={15} />
          </summary>
          <div className="credential-row-menu-panel">
            {Object.entries(actions).filter(([name]) =>
              name !== primaryAction && !(name === "audit" && primaryAction === "verify") &&
              !(name === "login" && loginBlockReason) && !(name === "verify" && blockReason) &&
              !(name === "reserve" && (!supportsReserve || !onEditReserve)),
            ).map(([, action]) => action)}
          </div>
        </details> : null}
      </div>
    </div>
  );
}

export function CredentialDialog({
  existingLabels,
  gitlabUsername,
  state,
  onChange,
  onClose,
  onSubmit,
}: {
  existingLabels: readonly string[];
  gitlabUsername?: string;
  state: CredentialDialogState;
  onChange: Dispatch<SetStateAction<CredentialDialogState>>;
  onClose: () => void;
  onSubmit: (state: CredentialDialogState) => void | Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    // showModal() is what gives focus trapping, the top layer and Escape.
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const addons = useContext(CodingAgentAddons);
  const login = isCodingAgentAddon(state.agent) ? addonLoginMethods(addons.find(entry => entry.id === state.agent)) : undefined;
  const kind = dialogKindOf(state);
  const unsupported = kind !== "custom" && kind !== "copilot" && login && !login.includes(kind === "oauth" ? "json" : kind);
  const labelError = credentialLabelError(state.label, existingLabels);
  const valueError = kind === "custom"
    ? !(state.baseUrl ?? "").trim() ? "请输入 Provider 端点" : !state.value.trim() ? "请输入 API Key" : null
    : credentialValueError(state.method, state.value, state.source, state.agent);
  const canSubmit = !labelError && !valueError && !state.submitting;
  const locked = !credentialDialogCanClose(state);
  const selectedSource = kind === "copilot" || kind === "custom" ? kind : state.agent;

  const cancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    if (locked) {
      event.preventDefault();
      return;
    }
    onClose();
  };

  const selectSource = (source: CredentialAgent | "copilot" | "custom") => {
    if (source === "copilot" || source === "custom") {
      onChange(withDialogKind(state, source));
      return;
    }
    const addon = addons.find(entry => entry.id === source);
    if (addon) {
      const method = addonLoginMethods(addon)[0];
      if (!method) {
        onChange({ ...credentialDialogInitialState(), label: state.label, agent: source });
        return;
      }
      onChange(withDialogKind({ ...state, agent: source, value: "", error: null }, method === "json" ? "oauth" : method));
      return;
    }
    let nextKind = kind === "copilot" || kind === "custom"
      ? source === "opencode" ? "oauth" : "apikey"
      : source === "opencode" && kind === "apikey"
        ? "oauth"
        : kind;
    if (nextKind === "interactive" && interactiveCreateBlockReason(source)) nextKind = "oauth";
    onChange(withDialogKind({
      ...state,
      agent: source,
      value: "",
      error: null,
    }, nextKind));
  };

  return (
    <dialog className="cred-dialog" data-testid="cred-dialog" onCancel={cancel} ref={dialogRef}>
      {!locked && <FormGuide agent={state.agent} kind={kind} unsupported={Boolean(unsupported)} />}
      <h4>新建凭证</h4>
      <GuideButton resumeOnly />
      <p className="cred-note">
        {gitlabUsername ? `当前身份 @${gitlabUsername}。` : ""}凭证名称只在控制台显示。
      </p>
      <label className="cred-step">
        <span>凭证来源</span>
        <span className="cred-select">
          <select
            aria-label="凭证来源"
            data-testid="cred-source-select"
            disabled={locked}
            onChange={(event) => selectSource(event.currentTarget.value as CredentialAgent | "copilot" | "custom")}
            value={selectedSource}
          >
            {(Object.keys(AGENT_LABEL) as CredentialAgent[]).map((agent) => (
              <option key={agent} value={agent}>{AGENT_LABEL[agent]}</option>
            ))}
            {addons.map(({ id, displayName }) => <option key={id} value={id}>{displayName} · {id}</option>)}
            <option value="copilot">{METHOD_LABEL.copilot}</option>
            <option value="custom">自定义 Provider</option>
          </select>
        </span>
      </label>
      {unsupported ? <>
        <p className="cred-note" role="status">此 Agent 未声明受支持的登录方式。请联系管理员检查扩展配置，已有凭证和绑定可继续查看。</p>
        <div className="auth-confirm-foot"><button className="btn" onClick={onClose} type="button">关闭</button></div>
      </> : <>
      {kind === "copilot" ? (
        <p className="cred-note">适用于 Codex 与 Claude Code；绑定后分别配置各 Runner 的模型映射。</p>
      ) : kind === "custom" ? (
        <label className="cred-step">
          <span>协议</span>
          <span className="cred-select">
            <select
              aria-label="Provider 协议"
              data-testid="cred-provider-protocol"
              disabled={locked}
              onChange={(event) => onChange({
                ...state,
                providerProtocol: event.currentTarget.value as CustomProviderProtocol,
                providerTest: undefined,
                providerCatalog: undefined,
                models: [],
              })}
              value={state.providerProtocol ?? "openai_responses"}
            >
              {(["openai_responses", "openai_chat", "anthropic_messages", "openai_chat_as_anthropic"] as CustomProviderProtocol[]).map((protocol) => (
                <option key={protocol} value={protocol}>{METHOD_LABEL[protocol]}</option>
              ))}
            </select>
          </span>
        </label>
      ) : <div className="cred-step">
        <span>类型</span>
        <div className="segmented" role="group" aria-label="凭证类型">
          <button
            aria-pressed={kind === "apikey"}
            className={kind === "apikey" ? "selected" : undefined}
            disabled={locked || state.agent === "opencode" || Boolean(login && !login.includes("apikey"))}
            onClick={() => onChange(withDialogKind(state, "apikey"))}
            title={state.agent === "opencode" ? "opencode 的凭证按 provider 区分，请粘贴 auth.json" : undefined}
            type="button"
          >
            {METHOD_LABEL.apikey}
          </button>
          <button
            aria-pressed={kind === "oauth"}
            className={kind === "oauth" ? "selected" : undefined}
            disabled={locked || Boolean(login && !login.includes("json"))}
            onClick={() => onChange(withDialogKind(state, "oauth"))}
            type="button"
          >
            {METHOD_LABEL.oauth}
          </button>
          <button
            aria-pressed={kind === "interactive"}
            className={kind === "interactive" ? "selected" : undefined}
            data-testid="cred-kind-interactive"
            disabled={locked || interactiveCreateBlockReason(state.agent) !== undefined || Boolean(login && !login.includes("interactive"))}
            onClick={() => onChange(withDialogKind(state, "interactive"))}
            title={interactiveCreateBlockReason(state.agent)}
            type="button"
          >
            交互式登录
          </button>
        </div>
      </div>}
      <label className="cred-step">
        <span>名称</span>
        <input
          disabled={locked}
          onChange={(event) => onChange({ ...state, label: event.currentTarget.value })}
          spellCheck={false}
          type="text"
          value={state.label}
        />
      </label>
      {state.label && labelError ? <p className="cred-note err" role="alert">{labelError}</p> : null}
      {kind === "interactive" ? (
        <p className="cred-note" data-testid="cred-interactive-note">
          保存后会在服务端容器内运行 <span className="mono">{INTERACTIVE_LOGIN_HINT[state.agent] ?? "dev-agent-addon auth login"}</span>
          {state.agent === "addon-agy"
            ? "。打开终端里的 Google 授权链接，登录后将授权码粘贴回终端并按回车。"
            : "，并弹出终端。按提示在浏览器完成授权即可，登录产物只写入服务端，浏览器不会经手令牌。"}
        </p>
      ) : kind === "copilot" ? (
        <p className="cred-note" data-testid="cred-copilot-note">
          保存后会打开 GitHub 设备授权；令牌由服务端加密保存，浏览器不会读取。
        </p>
      ) : kind === "custom" ? (
        <div className="cred-provider-fields">
          <label className="cred-step">
            <span>端点</span>
            <input
              disabled={locked}
              onChange={(event) => onChange({ ...state, baseUrl: event.currentTarget.value, providerTest: undefined, providerCatalog: undefined, models: [] })}
              placeholder="https://api.example.com/v1"
              spellCheck={false}
              type="url"
              value={state.baseUrl}
            />
          </label>
          <label className="cred-step">
            <span>API Key</span>
            <input
              autoComplete="new-password"
              disabled={locked}
              onChange={(event) => onChange({ ...state, value: event.currentTarget.value, providerTest: undefined, providerCatalog: undefined, models: [] })}
              spellCheck={false}
              type="password"
              value={state.value}
            />
          </label>
          <div className="cred-provider-test">
            <button
              className="btn"
              disabled={locked || !(state.baseUrl ?? "").trim() || !state.value.trim() || state.providerTest?.state === "testing"}
              onClick={() => {
                const request = {
                  method: state.providerProtocol ?? "openai_responses",
                  baseUrl: (state.baseUrl ?? "").trim(),
                  apiKey: state.value.trim(),
                };
                const matchesRequest = (current: CredentialDialogState) =>
                  (current.providerProtocol ?? "openai_responses") === request.method &&
                  (current.baseUrl ?? "").trim() === request.baseUrl &&
                  current.value.trim() === request.apiKey;
                onChange((current) => ({
                  ...current,
                  providerTest: { state: "testing", text: "正在连接并获取模型…" },
                  // Cleared up front, not only on success: a retest against
                  // the SAME endpoint that now fails (key rotated, model
                  // removed) must not leave the previous attempt's models
                  // sitting in the suggestion list as if they still applied.
                  providerCatalog: undefined,
                  error: null,
                }));
                void fetchCustomProviderModels(request).then((catalog) => onChange((current) =>
                  matchesRequest(current)
                    ? {
                        ...current,
                        providerTest: {
                          state: "ok",
                          text: catalogTestSuccessText(request.method, catalog.models.length),
                        },
                        providerCatalog: catalog.models,
                        error: null,
                      }
                    : current)).catch((error: unknown) => onChange((current) =>
                  matchesRequest(current)
                    ? { ...current, value: "", providerTest: { state: "error", text: createErrorMessage(error) + "。请重新填写 API Key。" }, providerCatalog: undefined }
                    : current));
              }}
              type="button"
            >
              测试并获取模型
            </button>
            {state.providerTest ? (
              <span className={`cred-note ${state.providerTest.state === "error" ? "err" : state.providerTest.state === "ok" ? "ok" : ""}`}>
                {state.providerTest.text}
                {state.providerTest.state === "error" ? (
                  <> <a href={reportIssueUrl} rel="noreferrer" target="_blank">提交 GitHub Issue</a></>
                ) : null}
              </span>
            ) : null}
          </div>
          <p className="cred-note">OpenAI Responses 支持 Codex；Chat Completions 支持 Codex / opencode；Anthropic Messages 与桥接协议支持 Claude Code / opencode。</p>
          {state.providerProtocol !== "openai_responses" ? (
            <OpencodeModelsEditor
              disabled={locked}
              models={state.models ?? []}
              onChange={(models) => onChange({ ...state, models })}
              suggestions={state.providerCatalog}
            />
          ) : null}
        </div>
      ) : (
      <label className="cred-step">
        <span>内容</span>
        {state.method === "apikey" ? (
          <input
            autoComplete="new-password"
            disabled={locked}
            onChange={(event) => onChange({ ...state, value: event.currentTarget.value })}
            placeholder={VALUE_PLACEHOLDER[state.agent]?.apikey ?? "粘贴此 Agent 的 API Key"}
            spellCheck={false}
            type="password"
            value={state.value}
          />
        ) : (
          <textarea
            autoComplete="off"
            disabled={locked}
            onChange={(event) => onChange({ ...state, value: event.currentTarget.value })}
            placeholder={VALUE_PLACEHOLDER[state.agent]?.oauth ?? '粘贴 addon 的 auth.json，每个值均为非空字符串，例如 {"ticket":"…"}'}
            rows={6}
            spellCheck={false}
            value={state.value}
          />
        )}
      </label>
      )}
      {state.value && valueError ? <p className="cred-note err" role="alert">{valueError}</p> : null}
      <p className="cred-note">凭证仅写入服务端，保存后不可回读。</p>
      {state.error ? <p className="cred-note err" role="alert">{state.error}</p> : null}
      <div className="auth-confirm-foot">
        <button className="btn" disabled={locked} onClick={onClose} type="button">
          取消
        </button>
        <button className="btn btn-primary" disabled={!canSubmit} onClick={() => void onSubmit(state)} type="button">
          {state.submitting
            ? "保存中…"
            : kind === "interactive"
              ? "保存并登录"
              : kind === "copilot"
                ? "连接 GitHub"
                : kind === "custom"
                  ? "保存 Provider"
                : "保存"}
        </button>
      </div>
      </>}
    </dialog>
  );
}

/**
 * OpenCode-only multi-model profile editor: lets the user add/remove model
 * ids (with an optional display name) beyond the single model a launch picks
 * at runtime. Picking a suggestion fills the id/name from the discovered
 * catalog so the user is not typing ids blind.
 */
export function OpencodeModelsEditor({
  models,
  onChange,
  disabled,
  suggestions,
}: {
  models: Array<{ id: string; name?: string }>;
  onChange: (models: Array<{ id: string; name?: string }>) => void;
  disabled?: boolean;
  suggestions?: Array<{ id: string; name?: string }>;
}) {
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");

  const addModel = (id: string, name?: string) => {
    const trimmedId = id.trim();
    if (!trimmedId || models.some((entry) => entry.id === trimmedId)) return;
    onChange([...models, { id: trimmedId, ...(name?.trim() ? { name: name.trim() } : {}) }]);
    setDraftId("");
    setDraftName("");
  };

  const removeModel = (id: string) => onChange(models.filter((entry) => entry.id !== id));

  const remainingSuggestions = (suggestions ?? []).filter(
    (candidate) => !models.some((entry) => entry.id === candidate.id),
  );

  return (
    <div className="cred-opencode-models" data-testid="cred-opencode-models">
      <p className="cred-note">
        opencode 的多模型 Profile（可选）：这里添加的模型会一并写入 opencode 配置，任务仍按运行偏好选择其中一个启动。
      </p>
      {models.length > 0 ? (
        <ul className="cred-model-list">
          {models.map((entry) => (
            <li className="cred-model-item" key={entry.id}>
              <span className="mono">{entry.id}</span>
              {entry.name ? <span className="cred-note">（{entry.name}）</span> : null}
              <button
                className="btn btn-danger"
                data-testid={`cred-opencode-model-remove-${entry.id}`}
                disabled={disabled}
                onClick={() => removeModel(entry.id)}
                type="button"
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="cred-model-add">
        <input
          aria-label="模型 ID"
          data-testid="cred-opencode-model-id"
          disabled={disabled}
          onChange={(event) => setDraftId(event.currentTarget.value)}
          placeholder="模型 ID，如 gpt-4o"
          spellCheck={false}
          type="text"
          value={draftId}
        />
        <input
          aria-label="显示名称（可选）"
          data-testid="cred-opencode-model-name"
          disabled={disabled}
          onChange={(event) => setDraftName(event.currentTarget.value)}
          placeholder="显示名称（可选）"
          spellCheck={false}
          type="text"
          value={draftName}
        />
        <button
          className="btn"
          data-testid="cred-opencode-model-add"
          disabled={disabled || !draftId.trim()}
          onClick={() => addModel(draftId, draftName)}
          type="button"
        >
          添加模型
        </button>
      </div>
      {remainingSuggestions.length > 0 ? (
        <div className="cred-model-suggestions">
          <span className="cred-note">测试连接发现的模型：</span>
          {remainingSuggestions.map((candidate) => (
            <button
              className="btn"
              data-testid={`cred-opencode-model-suggest-${candidate.id}`}
              disabled={disabled}
              key={candidate.id}
              onClick={() => addModel(candidate.id, candidate.name)}
              type="button"
            >
              + {candidate.name ?? candidate.id}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The device-flow dialog. It holds no secret: the user code is a one-time
 * pairing code GitHub shows on its own page, and the token never reaches the
 * browser at all — the server stores it encrypted on the credential row.
 */
export function CopilotDeviceDialog({
  state,
  onClose,
}: {
  state: { flow?: CopilotCredentialDeviceFlow; error: string | null; done: boolean };
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog className="cred-dialog cred-device" data-testid="cred-copilot-dialog" onCancel={onClose} ref={dialogRef}>
      <h4>连接 GitHub Copilot</h4>
      <GuideButton resumeOnly />
      {state.done ? (
        <p className="cred-note ok" data-testid="cred-copilot-done">已连接，凭证已保存。</p>
      ) : state.flow ? (
        <>
          <p className="cred-note">
            在 GitHub 打开下面的地址，输入验证码完成授权。本页会自动检测结果。
          </p>
          <p className="cred-device-code" data-testid="cred-copilot-code">{state.flow.userCode}</p>
          <p className="cred-note">
            <a href={state.flow.verificationUri} rel="noreferrer noopener" target="_blank">
              {state.flow.verificationUri}
            </a>
          </p>
          <p className="cred-note">凭证只保存在服务端并加密存储，浏览器不会拿到 GitHub 令牌。</p>
        </>
      ) : (
        <p className="cred-note">正在向 GitHub 申请验证码…</p>
      )}
      {state.error ? <p className="cred-note err" role="alert">{state.error}</p> : null}
      <div className="auth-confirm-foot">
        <button className="btn" data-testid="cred-copilot-close" onClick={onClose} type="button">
          {state.done ? "完成" : "取消"}
        </button>
      </div>
    </dialog>
  );
}

function DeleteCredentialDialog({
  credential,
  deleting,
  onCancel,
  onConfirm,
}: {
  credential: CredentialView;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog aria-modal="true" className="cred-dialog" data-testid="cred-delete-dialog" onCancel={onCancel} ref={dialogRef} role="dialog">
      <h4>删除凭证「{credential.label}」？</h4>
      <ul className="auth-impact-list">
        <li>
          {credential.bindingCount
            ? `该凭证的 ${credential.bindingCount} 处绑定立即失效`
            : "该凭证的全部绑定立即失效"}
        </li>
        <li>撤销该凭证签发的临时令牌，可能中断相关任务和会话。</li>
        <li>删除服务端保存的账号凭证，无法恢复。提供方的密钥和账号授权需另行撤销。</li>
        {credential.label === MIGRATED_COPILOT_LABEL ? (
          // The deployment-level Copilot row: the generic migration warning
          // below says nothing true about it.
          <li className="cred-warn">
            该凭证由启动期迁移从部署级 Copilot 凭证登记而来，删除后不会再自动登记。
          </li>
        ) : MIGRATED_LABEL_PATTERN.test(credential.label) ? (
          // Degraded check until P1-5 exposes a binding-scope summary: the
          // retired startup migration created `migrated-<agent>` rows bound to
          // system, and nothing else on the row tells them apart from a
          // self-created one. A user-made label can collide with this pattern,
          // so it over-warns rather than under-warns.
          <li className="cred-warn">
            该凭证由部署迁移自动建立，可能是本部署的默认凭证；删除后，未单独绑定凭证的项目将失去
            {credential.agent ? ` ${AGENT_LABEL[credential.agent] ?? credential.agent} ` : "该 agent "}
            的兜底凭证。删除前请确认。
          </li>
        ) : null}
      </ul>
      <div className="auth-confirm-foot">
        <button className="btn" disabled={deleting} onClick={onCancel} ref={cancelRef} type="button">
          取消
        </button>
        <button className="btn btn-danger" data-testid="cred-delete-confirm" disabled={deleting} onClick={onConfirm} type="button">
          {deleting ? "删除中…" : "删除"}
        </button>
      </div>
    </dialog>
  );
}

const RESERVE_PRESETS = [0, 10, 20, 30] as const;

function ReserveQuotaDialog({
  credential,
  onCancel,
  onSaved,
  onUnauthorized,
}: {
  credential: CredentialView;
  onCancel: () => void;
  onSaved: (updated: CredentialView) => void;
  onUnauthorized?: (error: unknown) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const isCodex = credential.agent === "codex" && credential.method === "oauth";
  const percentWindows = credential.quota?.windows.filter((w) => w.unit === "percent") ?? [];
  const hasShortWindow = percentWindows.some((w) => w.minutes !== undefined && w.minutes <= 1440);
  const hasWeeklyWindow = percentWindows.some((w) => w.minutes !== undefined && w.minutes > 1440);
  const showShort = !isCodex || hasShortWindow || !hasWeeklyWindow || Boolean(credential.reserveQuotaPercent);
  const showWeekly = isCodex && (hasWeeklyWindow || !hasShortWindow || Boolean(credential.reserveQuotaWeeklyPercent));

  const [shortRaw, setShortRaw] = useState(credential.reserveQuotaPercent ? String(credential.reserveQuotaPercent) : "0");
  const [weeklyRaw, setWeeklyRaw] = useState(credential.reserveQuotaWeeklyPercent ? String(credential.reserveQuotaWeeklyPercent) : "0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const parseField = (value: string) => (value.trim() === "" ? 0 : Number(value.trim()));
  const shortParsed = parseField(shortRaw);
  const weeklyParsed = parseField(weeklyRaw);
  const shortInvalid = showShort && (!Number.isInteger(shortParsed) || shortParsed < 0 || shortParsed > 99);
  const weeklyInvalid = showWeekly && (!Number.isInteger(weeklyParsed) || weeklyParsed < 0 || weeklyParsed > 99);
  const invalid = shortInvalid || weeklyInvalid;

  const save = async () => {
    if (invalid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const patch: { reserveQuotaPercent?: number | null; reserveQuotaWeeklyPercent?: number | null } = {};
      if (showShort) patch.reserveQuotaPercent = shortParsed === 0 ? null : shortParsed;
      if (showWeekly) patch.reserveQuotaWeeklyPercent = weeklyParsed === 0 ? null : weeklyParsed;
      const updated = await updateCredential(credential.id, patch);
      onSaved(updated);
    } catch (caught) {
      if (isSessionExpired(caught)) onUnauthorized?.(caught);
      setError(createErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      aria-label={`设置「${credential.label}」保底额度`}
      className="skill-dialog credential-reserve-dialog"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onCancel();
      }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title">
            <strong>保底额度</strong>
            <span>凭证「{credential.label}」</span>
          </span>
        </header>
        <div className="skill-dialog-body">
          <div className="cred-sub">
            当对应配额窗口的剩余百分比低于或等于保底值时，系统将暂停向此凭证分配 CI 任务，自动切换至同层其他可用凭证或上级群组兜底，直到该窗口重置恢复。
          </div>
          {showShort && (
            <div className="credential-reserve-group">
              <strong>{isCodex ? "5 小时窗口保底" : "配额保底"}</strong>
              <div className="credential-reserve-presets">
                {RESERVE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    className={shortParsed === preset ? "btn btn-primary" : "btn"}
                    disabled={busy}
                    onClick={() => {
                      setShortRaw(String(preset));
                      setError(null);
                    }}
                    type="button"
                  >
                    {preset === 0 ? "不设保底" : `${preset}%`}
                  </button>
                ))}
              </div>
              <label className="credential-reserve-input-row">
                <span>保留比例（0–99）</span>
                <input
                  aria-label={isCodex ? "5 小时窗口保底百分比" : "保底额度百分比"}
                  className="agent-auth-input mono"
                  disabled={busy}
                  inputMode="numeric"
                  max={99}
                  min={0}
                  onChange={(event) => {
                    setShortRaw(event.currentTarget.value);
                    setError(null);
                  }}
                  step={1}
                  type="number"
                  value={shortRaw}
                />
                <span>%</span>
              </label>
            </div>
          )}
          {showWeekly && (
            <div className="credential-reserve-group">
              <strong>每周窗口保底</strong>
              <div className="credential-reserve-presets">
                {RESERVE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    className={weeklyParsed === preset ? "btn btn-primary" : "btn"}
                    disabled={busy}
                    onClick={() => {
                      setWeeklyRaw(String(preset));
                      setError(null);
                    }}
                    type="button"
                  >
                    {preset === 0 ? "不设保底" : `${preset}%`}
                  </button>
                ))}
              </div>
              <label className="credential-reserve-input-row">
                <span>保留比例（0–99）</span>
                <input
                  aria-label="每周窗口保底百分比"
                  className="agent-auth-input mono"
                  disabled={busy}
                  inputMode="numeric"
                  max={99}
                  min={0}
                  onChange={(event) => {
                    setWeeklyRaw(event.currentTarget.value);
                    setError(null);
                  }}
                  step={1}
                  type="number"
                  value={weeklyRaw}
                />
                <span>%</span>
              </label>
            </div>
          )}
          {invalid && <InlineNotice tone="error">请输入 0 到 99 之间的整数百分比</InlineNotice>}
          {error && <InlineNotice title="保存失败" tone="error">{error}</InlineNotice>}
        </div>
        <footer className="skill-dialog-foot auth-confirm-foot">
          <button className="btn" disabled={busy} onClick={onCancel} type="button">取消</button>
          <button
            className="btn btn-primary"
            data-testid="cred-reserve-save"
            disabled={busy || invalid}
            onClick={() => void save()}
            type="button"
          >
            {busy ? "保存中…" : "保存"}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
