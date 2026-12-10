import {
  GitLabRequestError,
  type GitLabTokenScopes,
  type GitLabProject,
  type GitLabProjectHook,
  type GitLabProjectHookInput,
  type GitLabProjectMember,
  type GitLabUserDetails,
} from "@ci-agent/gitlab";

export const MAINTAINER_ACCESS = 40;
export const DEVELOPER_ACCESS = 30;
export const MAX_CONNECT_PROJECTS = 100;
/** Ids per `connect-status` request: one console page. */
export const MAX_STATUS_PROJECTS = 20;
/** Pages of 100 walked for a wildcard candidate listing (→ at most 2000 projects). */
export const CANDIDATE_MAX_PAGES = 20;
export const STATUS_CHECK_CONCURRENCY = 5;

export type ProjectConnectMissing =
  | "bot_access"
  | "webhook"
  | "merge_request_event"
  | "issue_event"
  | "note_event"
  | "pipeline_event"
  | "ssl_verification"
  | "hook_disabled";

export type ProjectConnectStatus = "configured" | "partial" | "unconfigured" | "unknown";

export interface ProjectConnectPreviewItem {
  id: number;
  name?: string;
  pathWithNamespace: string;
  webUrl: string;
  status: ProjectConnectStatus;
  missing: ProjectConnectMissing[];
  /** Bot's effective access level in the project (0 = not a member). */
  botAccessLevel: number;
  /** Set when `status === "unknown"`: why the probe could not decide. */
  error?: string;
  /** Machine-readable reason for `unknown` (e.g. `insufficient_permission`). */
  code?: string;
}

export interface ProjectConnectCandidate {
  id: number;
  /** Lower ranks are exact matches and stay first across loaded search pages. */
  matchRank?: 0 | 1 | 2;
  name?: string;
  pathWithNamespace: string;
  webUrl: string;
}

export interface ProjectConnectCandidates {
  pattern: string;
  botUsername: string;
  webhookUrl: string;
  sslVerification: boolean;
  requiredEvents: string[];
  projects: ProjectConnectCandidate[];
  /** True when the wildcard listing stopped at CANDIDATE_MAX_PAGES. */
  truncated: boolean;
  nextPage?: number;
}

export type ProjectConnectStepAction = "skipped" | "added" | "updated" | "created" | "failed" | "not_run";

export interface ProjectConnectStepResult {
  action: ProjectConnectStepAction;
  error?: string;
}

export interface ProjectConnectResult {
  id: number;
  pathWithNamespace?: string;
  webUrl?: string;
  status: "ok" | "partial" | "failed";
  member: ProjectConnectStepResult;
  hook: ProjectConnectStepResult;
  error?: string;
  /** Whether the repo_connect audit row for this project was persisted. */
  audit?: { recorded: boolean; error?: string };
}

export type ProjectDisconnectHookAction = "removed" | "not_found" | "failed" | "not_run";
export type ProjectDisconnectMemberAction = "removed" | "not_found" | "inherited_skipped" | "failed" | "not_run";

export interface ProjectDisconnectResult {
  id: number;
  pathWithNamespace?: string;
  webUrl?: string;
  status: "ok" | "partial" | "failed";
  hook: { action: ProjectDisconnectHookAction; error?: string };
  member: { action: ProjectDisconnectMemberAction; error?: string };
  error?: string;
  /** Whether the repo_disconnect audit row for this project was persisted. */
  audit?: { recorded: boolean; error?: string };
}

export class ProjectConnectError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ProjectConnectGitLab {
  listMemberProjects(options: { minAccessLevel: number; archived?: boolean; maxPages?: number; page?: number; perPage?: number; search?: string }): Promise<{ items: GitLabProject[]; truncated: boolean }>;
  /** `signal` lets a caller with its own deadline cancel the request (GitLabClient supports it). */
  getProject(projectId: number | string, signal?: AbortSignal): Promise<GitLabProject>;
  getProjectMemberAll(projectId: number | string, userId: number): Promise<GitLabProjectMember | undefined>;
  getProjectDirectMember(projectId: number | string, userId: number): Promise<GitLabProjectMember | undefined>;
  addProjectMember(projectId: number | string, userId: number, accessLevel: number): Promise<GitLabProjectMember>;
  updateProjectMember(projectId: number | string, userId: number, accessLevel: number): Promise<GitLabProjectMember>;
  removeProjectMember(projectId: number | string, userId: number): Promise<boolean>;
  listProjectHooks(projectId: number | string): Promise<GitLabProjectHook[]>;
  createProjectHook(projectId: number | string, hook: GitLabProjectHookInput): Promise<GitLabProjectHook>;
  updateProjectHook(projectId: number | string, hookId: number, hook: GitLabProjectHookInput): Promise<GitLabProjectHook>;
  deleteProjectHook(projectId: number | string, hookId: number): Promise<boolean>;
  getUserByUsername(username: string): Promise<GitLabUserDetails | undefined>;
}

export interface ProjectConnectSettings {
  gitlabUrl: string;
  publicBaseUrl: string;
  botUsername: string;
  webhookSecret?: string;
  /** Identity of the bot token (`GET /user` as the bot); absent when the deployment cannot probe it. */
  botIdentity?: () => Promise<GitLabUserDetails | undefined>;
  /**
   * Scopes of the bot token (`GET /personal_access_tokens/self`). Classic
   * tokens must carry `api`; granular PATs are refused until their permission
   * model is mapped; `unsupported` (instance lacks the endpoint) lets the
   * identity check alone decide.
   */
  botTokenScopes?: () => Promise<GitLabTokenScopes>;
}

export const MAX_PATTERN_LENGTH = 512;

export type ProjectPattern =
  | { kind: "wildcard"; matches: (path: string) => boolean; raw: string }
  | { kind: "id"; id: number; raw: string }
  | { kind: "path"; path: string; raw: string };

/**
 * `*` is the only metacharacter and matches across `/`. Anything else,
 * including regex specials, is literal. A bare id, a full `group/project`
 * path or a project URL on the configured GitLab host resolves exactly.
 */
export function parseProjectPattern(raw: unknown, gitlabUrl: string): ProjectPattern {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input) {
    throw new ProjectConnectError(400, "请输入项目 URL、数字 ID、完整路径或包含 * 的模式", "invalid_pattern");
  }
  if (input.length > MAX_PATTERN_LENGTH) {
    throw new ProjectConnectError(400, `匹配模式最长 ${MAX_PATTERN_LENGTH} 个字符`, "invalid_pattern");
  }
  if (input.includes("*")) {
    if (/^[a-z]+:\/\//i.test(input)) {
      throw new ProjectConnectError(400, "项目 URL 中不能包含通配符 *", "invalid_pattern");
    }
    return { kind: "wildcard", matches: wildcardMatcher(input), raw: input };
  }
  if (/^\d+$/.test(input)) {
    const id = Number(input);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ProjectConnectError(400, "项目 ID 无效", "invalid_pattern");
    }
    return { kind: "id", id, raw: input };
  }
  if (/^[a-z]+:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new ProjectConnectError(400, "项目 URL 无法解析", "invalid_pattern");
    }
    const base = new URL(gitlabUrl);
    if (url.origin !== base.origin) {
      throw new ProjectConnectError(400, `仅支持当前 GitLab 实例（${base.origin}）的项目 URL`, "invalid_pattern");
    }
    const basePath = base.pathname.replace(/\/+$/, "");
    let path = url.pathname;
    if (basePath) {
      // A relative-URL GitLab (`https://host/gitlab`) only owns URLs under that
      // mount; `/gitlabfoo/...` or `/team/project` belong to something else.
      if (path !== basePath && !path.startsWith(`${basePath}/`)) {
        throw new ProjectConnectError(400, `项目 URL 必须位于当前 GitLab 实例路径（${base.origin}${basePath}/）下`, "invalid_pattern");
      }
      path = path.slice(basePath.length);
    }
    path = path.replace(/^\/+|\/+$/g, "");
    const dashIndex = path.indexOf("/-/");
    if (dashIndex >= 0) path = path.slice(0, dashIndex);
    path = path.replace(/\.git$/, "");
    return pathPattern(path, input);
  }
  return pathPattern(input.replace(/^\/+|\/+$/g, ""), input);
}

/**
 * Linear-time `*` glob (case-insensitive, `*` spans `/`). Runs on every project
 * the user administers, so it must not be a backtracking regex: a pattern like
 * `g/*a*a*a…*b` against a long path would otherwise stall the event loop.
 */
export function wildcardMatcher(pattern: string): (path: string) => boolean {
  const segments = pattern.toLowerCase().split("*");
  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  const middle = segments.slice(1, -1).filter((segment) => segment.length > 0);
  return (path) => {
    const value = path.toLowerCase();
    if (!value.startsWith(first)) return false;
    if (value.length < first.length + last.length || !value.endsWith(last)) return false;
    let cursor = first.length;
    const end = value.length - last.length;
    // Greedy left-to-right placement of each literal segment is optimal for
    // `*`-only globs, so a single pass decides the match.
    for (const segment of middle) {
      const index = value.indexOf(segment, cursor);
      if (index < 0 || index + segment.length > end) return false;
      cursor = index + segment.length;
    }
    return true;
  };
}

function pathPattern(path: string, raw: string): ProjectPattern {
  if (!path || !path.includes("/") || !/^[\w.][\w.\-]*(?:\/[\w.][\w.\-]*)+$/.test(path)) {
    throw new ProjectConnectError(400, "项目路径必须是完整的 group/project 形式", "invalid_pattern");
  }
  return { kind: "path", path, raw };
}

/**
 * Pipeline events are always required: CI failures on a reviewed MR need to be
 * observed even when automatic fixing is off, and the webhook decider already
 * gates what happens with them on `MR_AUTO_FIX_ENABLED`.
 */
export function requiredHookEvents(): Array<{
  field: keyof GitLabProjectHook & keyof GitLabProjectHookInput;
  missing: ProjectConnectMissing;
}> {
  return [
    { field: "merge_requests_events", missing: "merge_request_event" },
    { field: "issues_events", missing: "issue_event" },
    { field: "note_events", missing: "note_event" },
    { field: "pipeline_events", missing: "pipeline_event" },
  ];
}

export function webhookTargetUrl(settings: Pick<ProjectConnectSettings, "publicBaseUrl">): string {
  return `${settings.publicBaseUrl.replace(/\/+$/, "")}/gitlab/webhook`;
}

/**
 * SSL verification only makes sense for an https target; GitLab rejects or
 * fails deliveries to a plain-http hook with the flag on. Derived from
 * PUBLIC_BASE_URL so http test deployments and https production converge.
 */
export function webhookSslVerification(settings: Pick<ProjectConnectSettings, "publicBaseUrl">): boolean {
  return settings.publicBaseUrl.trim().toLowerCase().startsWith("https://");
}

function effectiveAccessLevel(project: GitLabProject): number {
  return Math.max(
    project.permissions?.project_access?.access_level ?? 0,
    project.permissions?.group_access?.access_level ?? 0,
  );
}

function findTargetHook(hooks: GitLabProjectHook[], target: string): GitLabProjectHook | undefined {
  return hooks.find((hook) => typeof hook.url === "string" && hook.url.replace(/\/+$/, "") === target);
}

function hookMissing(
  hook: GitLabProjectHook | undefined,
  settings: ProjectConnectSettings,
): ProjectConnectMissing[] {
  if (!hook) return ["webhook"];
  const missing: ProjectConnectMissing[] = [];
  for (const event of requiredHookEvents()) {
    if (hook[event.field] !== true) missing.push(event.missing);
  }
  if (webhookSslVerification(settings) && hook.enable_ssl_verification === false) missing.push("ssl_verification");
  if (hookIsDisabled(hook)) missing.push("hook_disabled");
  return missing;
}

/**
 * GitLab auto-disables a hook after repeated delivery failures and stops
 * sending events until it is re-enabled; a "complete" but disabled hook is
 * not a working integration.
 */
function hookIsDisabled(hook: GitLabProjectHook): boolean {
  if (hook.alert_status && hook.alert_status !== "executable") return true;
  return typeof hook.disabled_until === "string" && new Date(hook.disabled_until).getTime() > Date.now();
}

function statusFrom(botAccess: boolean, hook: GitLabProjectHook | undefined, hookMissingList: ProjectConnectMissing[]): {
  status: ProjectConnectStatus;
  missing: ProjectConnectMissing[];
} {
  const missing: ProjectConnectMissing[] = [...(botAccess ? [] : ["bot_access" as const]), ...hookMissingList];
  if (missing.length === 0) return { status: "configured", missing };
  if (!botAccess && !hook) return { status: "unconfigured", missing };
  return { status: "partial", missing };
}

/**
 * The account that receives Developer access must be the one the bot token
 * actually authenticates as. When the deployment can probe that identity, it
 * is authoritative: a probe failure means the bot token itself is unusable, so
 * onboarding stops rather than granting access based on a configured name.
 * The username lookup only remains for runtimes with no bot client at all.
 */
async function resolveBotUser(client: ProjectConnectGitLab, settings: ProjectConnectSettings): Promise<number> {
  if (settings.botIdentity) {
    let tokenIdentity: GitLabUserDetails | undefined;
    try {
      tokenIdentity = await settings.botIdentity();
    } catch (error) {
      throw new ProjectConnectError(
        503,
        `无法确认机器人 token 身份（${summarizeError(error)}），请检查 GITLAB_FE_PR_TOKEN 是否有效后重试`,
        "bot_identity_unavailable",
      );
    }
    if (typeof tokenIdentity?.id !== "number") {
      throw new ProjectConnectError(503, "机器人 token 未返回有效用户身份，请检查 GITLAB_FE_PR_TOKEN", "bot_identity_unavailable");
    }
    if (tokenIdentity.username && tokenIdentity.username.toLowerCase() !== settings.botUsername.toLowerCase()) {
      throw new ProjectConnectError(
        500,
        `机器人 token 属于 @${tokenIdentity.username}，与配置的机器人用户名 @${settings.botUsername} 不一致，请修正 GITLAB_FE_PR_TOKEN_NAME`,
        "bot_identity_mismatch",
      );
    }
    // `/user` succeeds for a read_user-only token, which could not clone or
    // comment later. Check scopes when GitLab can report them.
    if (settings.botTokenScopes) {
      let report: GitLabTokenScopes;
      try {
        report = await settings.botTokenScopes();
      } catch (error) {
        throw new ProjectConnectError(
          503,
          `无法确认机器人 token 权限范围（${summarizeError(error)}），请稍后重试`,
          "bot_token_scope_unavailable",
        );
      }
      if (report.kind === "classic" && !report.scopes.includes("api")) {
        throw new ProjectConnectError(
          500,
          `机器人 token 缺少 api scope（当前：${report.scopes.join(", ") || "无"}），接入后机器人无法读取仓库或回写评论，请更换 GITLAB_FE_PR_TOKEN`,
          "bot_token_insufficient_scope",
        );
      }
      if (report.kind === "granular") {
        // Granular PAT permissions are not mapped to the bot's needs yet;
        // refusing is safer than treating them as a full-access classic token.
        throw new ProjectConnectError(
          500,
          "机器人 token 是细粒度 PAT，当前无法校验其是否具备仓库读取与评论写入权限，请改用带 api scope 的经典 PAT",
          "bot_token_granular_unsupported",
        );
      }
    }
    return tokenIdentity.id;
  }
  const bot = await client.getUserByUsername(settings.botUsername);
  if (typeof bot?.id !== "number") {
    throw new ProjectConnectError(502, `GitLab 中不存在机器人账号 @${settings.botUsername}`, "bot_user_not_found");
  }
  return bot.id;
}

/**
 * Bot user id for disconnect: looked up by the CONFIGURED username through the
 * caller's own OAuth client, never through the bot's PAT. Disconnecting is the
 * one flow that must keep working after the bot token expires — a Maintainer
 * retiring a dead bot cannot be blocked by that same dead token — and the
 * onboarding-time scope checks (api scope, granular PAT) are irrelevant to a
 * removal. Falls back to the PAT identity only when the username lookup finds
 * nothing, so a renamed bot account still resolves.
 */
async function resolveBotUserForDisconnect(client: ProjectConnectGitLab, settings: ProjectConnectSettings): Promise<number> {
  const bot = await client.getUserByUsername(settings.botUsername).catch(() => undefined);
  if (typeof bot?.id === "number") return bot.id;
  if (settings.botIdentity) {
    const identity = await settings.botIdentity().catch(() => undefined);
    if (typeof identity?.id === "number") return identity.id;
  }
  throw new ProjectConnectError(502, `GitLab 中不存在机器人账号 @${settings.botUsername}`, "bot_user_not_found");
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function candidateOf(project: GitLabProject, settings: ProjectConnectSettings): ProjectConnectCandidate {
  return {
    id: project.id,
    ...(project.name ? { name: project.name } : {}),
    pathWithNamespace: project.path_with_namespace,
    webUrl: project.web_url ?? `${settings.gitlabUrl.replace(/\/+$/, "")}/${project.path_with_namespace}`,
  };
}

/**
 * Re-reads one project with the caller's token and enforces the single-project
 * onboarding gate (exists, not archived, Maintainer+). Throws ProjectConnectError.
 */
async function loadManageableProject(client: ProjectConnectGitLab, projectId: number | string): Promise<GitLabProject> {
  let project: GitLabProject;
  try {
    project = await client.getProject(projectId);
  } catch (error) {
    if (error instanceof GitLabRequestError && error.statusCode === 404) {
      throw new ProjectConnectError(404, "项目不存在或当前账号无权访问", "project_not_found");
    }
    throw error;
  }
  if (project.archived === true) {
    throw new ProjectConnectError(400, "该项目已归档，不能接入", "project_archived");
  }
  if (effectiveAccessLevel(project) < MAINTAINER_ACCESS) {
    throw new ProjectConnectError(403, "当前账号在该项目缺少 Maintainer 及以上权限", "insufficient_permission");
  }
  return project;
}

/**
 * Step 1 of the console flow: match only, no per-project probing. A wildcard
 * walks at most CANDIDATE_MAX_PAGES pages and reports `truncated`; the
 * client pages the result and asks `inspectProjectStatus` per page.
 */
export async function listProjectConnectCandidates(
  client: ProjectConnectGitLab,
  settings: ProjectConnectSettings,
  rawPattern: unknown,
): Promise<ProjectConnectCandidates> {
  const pattern = parseProjectPattern(rawPattern, settings.gitlabUrl);
  let projects: ProjectConnectCandidate[];
  let truncated = false;
  if (pattern.kind === "wildcard") {
    const all = await client.listMemberProjects({ minAccessLevel: MAINTAINER_ACCESS, archived: false, maxPages: CANDIDATE_MAX_PAGES });
    truncated = all.truncated;
    projects = all.items
      .filter((project) => project.archived !== true && typeof project.path_with_namespace === "string")
      .filter((project) => pattern.matches(project.path_with_namespace))
      .map((project) => candidateOf(project, settings));
  } else {
    const project = await loadManageableProject(client, pattern.kind === "id" ? pattern.id : pattern.path);
    projects = [candidateOf(project, settings)];
  }
  projects.sort((a, b) => a.pathWithNamespace.localeCompare(b.pathWithNamespace));
  return candidateResult(settings, pattern.raw, projects, truncated);
}

function candidateResult(settings: ProjectConnectSettings, pattern: string, projects: ProjectConnectCandidate[], truncated = false): ProjectConnectCandidates {
  return {
    pattern,
    botUsername: settings.botUsername,
    webhookUrl: webhookTargetUrl(settings),
    sslVerification: webhookSslVerification(settings),
    requiredEvents: requiredHookEvents().map((event) => event.field),
    projects,
    truncated,
  };
}

/** Read one GitLab page for the onboarding picker. Explicit URL and ID inputs are exact lookups. */
export async function searchProjectConnectCandidates(
  client: ProjectConnectGitLab,
  settings: ProjectConnectSettings,
  rawPattern: unknown,
  rawPage: unknown,
): Promise<ProjectConnectCandidates> {
  const pattern = typeof rawPattern === "string" ? rawPattern.trim() : "";
  const page = typeof rawPage === "string" && /^\d+$/.test(rawPage) ? Number(rawPage) : NaN;
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new ProjectConnectError(400, "页码必须是正整数", "invalid_page");
  }
  if (!pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new ProjectConnectError(400, `请输入 1–${MAX_PATTERN_LENGTH} 个字符的项目关键词`, "invalid_pattern");
  }

  try {
    const exact = /^\d+$|^[a-z]+:\/\//i.test(pattern);
    const isPath = !pattern.includes("*") && /^[\w.][\w.\-]*(?:\/[\w.][\w.\-]*)+$/.test(pattern);
    if (exact || (isPath && page === 1)) {
      const parsed = parseProjectPattern(pattern, settings.gitlabUrl);
      if (parsed.kind !== "wildcard") {
        // Move straight to an exact hit; only a missing full-path input can be
        // a partial namespace search. An ID or URL never expands.
        try {
          if (page > 1) return candidateResult(settings, pattern, []);
          const project = await loadManageableProject(client, parsed.kind === "id" ? parsed.id : parsed.path);
          return candidateResult(settings, pattern, [candidateOf(project, settings)]);
        } catch (error) {
          if (exact || !(error instanceof ProjectConnectError) || error.code !== "project_not_found") throw error;
        }
      }
    }

    const matches = pattern.includes("*") ? wildcardMatcher(pattern) : undefined;
    // Every non-wildcard path part must occur in a glob hit, so the longest
    // part can narrow GitLab's query without discarding matches.
    const search = matches
      ? pattern.split(/[*/]+/).sort((a, b) => b.length - a.length)[0]
      : pattern.split("/").filter(Boolean).join(" ");
    const found = await client.listMemberProjects({
      minAccessLevel: MAINTAINER_ACCESS, archived: false, page, perPage: MAX_STATUS_PROJECTS,
      ...(search ? { search } : {}),
    });
    const text = pattern.toLowerCase();
    const matchRank = (project: ProjectConnectCandidate): NonNullable<ProjectConnectCandidate["matchRank"]> => {
      const path = project.pathWithNamespace.toLowerCase();
      return path === text ? 0 : project.name?.toLowerCase() === text || path.slice(path.lastIndexOf("/") + 1) === text ? 1 : 2;
    };
    const projects = found.items
      .filter((project) => project.archived !== true && typeof project.path_with_namespace === "string")
      .filter((project) => !matches || matches(project.path_with_namespace))
      .map((project) => candidateOf(project, settings))
      .map((project) => ({ ...project, matchRank: matchRank(project) }))
      .sort((a, b) => a.matchRank - b.matchRank);
    return { ...candidateResult(settings, pattern, projects), ...(found.truncated ? { nextPage: page + 1 } : {}) };
  } catch (error) {
    if (error instanceof GitLabRequestError && error.statusCode === 429) {
      const retryHeader = error.retryAfter ?? "";
      const delay = /^\d+$/.test(retryHeader) ? Number(retryHeader) : Math.ceil((Date.parse(retryHeader) - Date.now()) / 1000);
      const retryAfterSeconds = Number.isFinite(delay) && delay > 0 ? Math.min(delay, 2_147_483) : undefined;
      throw new ProjectConnectError(429, "GitLab 搜索请求过多，请稍后重试", "gitlab_rate_limited",
        retryAfterSeconds ? { retryAfterSeconds } : {});
    }
    if (error instanceof GitLabRequestError && error.statusCode >= 500) {
      throw new ProjectConnectError(503, "GitLab 搜索暂时不可用，请稍后重试", "gitlab_unavailable");
    }
    throw error;
  }
}

/**
 * Probes bot membership + webhook for already-vetted projects. One project's
 * failure yields `status: "unknown"` for that row instead of failing the batch.
 */
export async function inspectProjects(
  client: ProjectConnectGitLab,
  settings: ProjectConnectSettings,
  projects: ProjectConnectCandidate[],
  botUserId: number,
): Promise<ProjectConnectPreviewItem[]> {
  const target = webhookTargetUrl(settings);
  return mapLimit(projects, STATUS_CHECK_CONCURRENCY, async (project): Promise<ProjectConnectPreviewItem> => {
    try {
      const [member, hooks] = await Promise.all([
        client.getProjectMemberAll(project.id, botUserId),
        client.listProjectHooks(project.id),
      ]);
      const botAccessLevel = member?.access_level ?? 0;
      const botAccess = botAccessLevel >= DEVELOPER_ACCESS;
      const hook = findTargetHook(hooks, target);
      const { status, missing } = statusFrom(botAccess, hook, hookMissing(hook, settings));
      return { ...project, status, missing, botAccessLevel };
    } catch (error) {
      return { ...project, status: "unknown", missing: [], botAccessLevel: 0, error: summarizeError(error) };
    }
  });
}

export function parseStatusProjectIds(body: unknown): number[] {
  const ids = (body as { projectIds?: unknown } | null)?.projectIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ProjectConnectError(400, "projectIds 必须是非空的数字项目 ID 数组", "invalid_project_ids");
  }
  if (ids.length > MAX_STATUS_PROJECTS) {
    throw new ProjectConnectError(400, `单次最多检测 ${MAX_STATUS_PROJECTS} 个项目`, "too_many_ids", { limit: MAX_STATUS_PROJECTS });
  }
  return dedupePositiveIds(ids);
}

/**
 * Step 2 of the console flow (`connect-status`): every id is re-read with the
 * caller's token and must pass the Maintainer+ gate; a gate failure is an
 * `unknown` row carrying the gate's code, never a whole-request error.
 */
export async function inspectProjectStatus(
  client: ProjectConnectGitLab,
  settings: ProjectConnectSettings,
  projectIds: number[],
): Promise<ProjectConnectPreviewItem[]> {
  const botUserId = await resolveBotUser(client, settings);
  const gated = await mapLimit(projectIds, STATUS_CHECK_CONCURRENCY, async (id): Promise<{ id: number; project?: ProjectConnectCandidate; item?: ProjectConnectPreviewItem }> => {
    try {
      return { id, project: candidateOf(await loadManageableProject(client, id), settings) };
    } catch (error) {
      const item: ProjectConnectPreviewItem = {
        id,
        pathWithNamespace: "",
        webUrl: "",
        status: "unknown",
        missing: [],
        botAccessLevel: 0,
        error: error instanceof ProjectConnectError ? error.message : summarizeError(error),
        ...(error instanceof ProjectConnectError ? { code: error.code } : {}),
      };
      return { id, item };
    }
  });
  const probed = await inspectProjects(client, settings, gated.flatMap((entry) => (entry.project ? [entry.project] : [])), botUserId);
  const byId = new Map(probed.map((item) => [item.id, item]));
  return gated.map((entry) => entry.item ?? byId.get(entry.id)!);
}

function dedupePositiveIds(ids: unknown[]): number[] {
  const seen = new Set<number>();
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new ProjectConnectError(400, "projectIds 只能包含正整数项目 ID", "invalid_project_ids");
    }
    if (seen.has(id)) {
      throw new ProjectConnectError(400, `projectIds 中存在重复的项目 ID ${id}`, "invalid_project_ids");
    }
    seen.add(id);
  }
  return [...seen];
}

export function parseConnectProjectIds(body: unknown): number[] {
  const ids = (body as { projectIds?: unknown } | null)?.projectIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ProjectConnectError(400, "projectIds 必须是非空的数字项目 ID 数组", "invalid_project_ids");
  }
  if (ids.length > MAX_CONNECT_PROJECTS) {
    throw new ProjectConnectError(400, `单次最多接入 ${MAX_CONNECT_PROJECTS} 个项目`, "invalid_project_ids");
  }
  return dedupePositiveIds(ids);
}

export interface ConnectProjectsOptions {
  /**
   * Persist the audit row for one project. A rejection is reported back on
   * the result as `audit.recorded=false` rather than hidden or turned into a
   * whole-request failure after GitLab writes have already happened.
   */
  onResult?: (result: ProjectConnectResult) => Promise<void> | void;
  /** Strings that must never appear in error summaries (tokens, secrets). */
  redact?: string[];
}

/**
 * Writes for the ids the operator confirmed. Each project is re-read first so a
 * permission lost since the preview aborts before any write. Steps are
 * idempotent: re-running converges on the same membership and hook.
 */
export async function connectProjects(
  client: ProjectConnectGitLab,
  settings: ProjectConnectSettings,
  projectIds: number[],
  options: ConnectProjectsOptions = {},
): Promise<ProjectConnectResult[]> {
  const botUserId = await resolveBotUser(client, settings);
  const target = webhookTargetUrl(settings);
  const redact = [...(options.redact ?? []), ...(settings.webhookSecret ? [settings.webhookSecret] : [])];
  const summarize = (error: unknown) => summarizeError(error, redact);

  const recordAudit = async (result: ProjectConnectResult) => {
    if (!options.onResult) return;
    try {
      await options.onResult(result);
      result.audit = { recorded: true };
    } catch (error) {
      result.audit = { recorded: false, error: summarize(error) };
    }
  };

  return mapLimit(projectIds, STATUS_CHECK_CONCURRENCY, async (id): Promise<ProjectConnectResult> => {
    const notRun: ProjectConnectStepResult = { action: "not_run" };
    let result: ProjectConnectResult;
    let project: GitLabProject | undefined;
    try {
      project = await client.getProject(id);
    } catch (error) {
      const missing = error instanceof GitLabRequestError && error.statusCode === 404;
      result = {
        id,
        status: "failed",
        member: notRun,
        hook: notRun,
        error: missing ? "项目不存在或当前账号已失去访问权限" : summarize(error),
      };
      await recordAudit(result);
      return result;
    }
    const base = { id, pathWithNamespace: project.path_with_namespace, webUrl: project.web_url };
    if (project.archived === true) {
      result = { ...base, status: "failed", member: notRun, hook: notRun, error: "项目已归档" };
      await recordAudit(result);
      return result;
    }
    if (effectiveAccessLevel(project) < MAINTAINER_ACCESS) {
      result = {
        ...base,
        status: "failed",
        member: notRun,
        hook: notRun,
        error: "当前账号在该项目缺少 Maintainer 及以上权限",
      };
      await recordAudit(result);
      return result;
    }

    const member = await ensureBotMember(client, id, botUserId).catch((error): ProjectConnectStepResult => ({
      action: "failed",
      error: summarize(error),
    }));
    const hook = await ensureHook(client, id, target, settings).catch((error): ProjectConnectStepResult => ({
      action: "failed",
      error: summarize(error),
    }));
    const failures = [member, hook].filter((step) => step.action === "failed").length;
    result = {
      ...base,
      status: failures === 0 ? "ok" : failures === 2 ? "failed" : "partial",
      member,
      hook,
    };
    await recordAudit(result);
    return result;
  });
}

export interface DisconnectProjectsOptions {
  onResult?: (result: ProjectDisconnectResult) => Promise<void> | void;
  redact?: string[];
}

/**
 * Reverse of `connectProjects` for the ids the operator confirmed: delete this
 * deployment's webhook and drop the bot's DIRECT membership. Access the bot
 * inherits from a group is left alone (reported as `inherited_skipped`), since
 * touching it would change every other project in that group.
 */
export async function disconnectProjects(
  client: ProjectConnectGitLab,
  settings: ProjectConnectSettings,
  projectIds: number[],
  options: DisconnectProjectsOptions = {},
): Promise<ProjectDisconnectResult[]> {
  const botUserId = await resolveBotUserForDisconnect(client, settings);
  const target = webhookTargetUrl(settings);
  const redact = [...(options.redact ?? []), ...(settings.webhookSecret ? [settings.webhookSecret] : [])];
  const summarize = (error: unknown) => summarizeError(error, redact);

  const recordAudit = async (result: ProjectDisconnectResult) => {
    if (!options.onResult) return;
    try {
      await options.onResult(result);
      result.audit = { recorded: true };
    } catch (error) {
      result.audit = { recorded: false, error: summarize(error) };
    }
  };

  return mapLimit(projectIds, STATUS_CHECK_CONCURRENCY, async (id): Promise<ProjectDisconnectResult> => {
    const notRun = { action: "not_run" as const };
    let result: ProjectDisconnectResult;
    let project: GitLabProject;
    try {
      project = await loadManageableProject(client, id);
    } catch (error) {
      const message = error instanceof ProjectConnectError
        ? (error.code === "project_not_found" ? "项目不存在或当前账号已失去访问权限" : error.message)
        : summarize(error);
      result = { id, status: "failed", hook: notRun, member: notRun, error: message };
      await recordAudit(result);
      return result;
    }
    const base = { id, pathWithNamespace: project.path_with_namespace, webUrl: project.web_url };

    const hook = await removeTargetHook(client, id, target).catch((error) => ({ action: "failed" as const, error: summarize(error) }));
    const member = await removeDirectBotMember(client, id, botUserId).catch((error) => ({ action: "failed" as const, error: summarize(error) }));
    const failures = [hook, member].filter((step) => step.action === "failed").length;
    result = {
      ...base,
      status: failures === 0 ? "ok" : failures === 2 ? "failed" : "partial",
      hook,
      member,
    };
    await recordAudit(result);
    return result;
  });
}

async function removeTargetHook(
  client: ProjectConnectGitLab,
  projectId: number,
  target: string,
): Promise<{ action: ProjectDisconnectHookAction; error?: string }> {
  const existing = findTargetHook(await client.listProjectHooks(projectId), target);
  if (!existing) return { action: "not_found" };
  const removed = await client.deleteProjectHook(projectId, existing.id);
  return { action: removed ? "removed" : "not_found" };
}

async function removeDirectBotMember(
  client: ProjectConnectGitLab,
  projectId: number,
  botUserId: number,
): Promise<{ action: ProjectDisconnectMemberAction; error?: string }> {
  const direct = await client.getProjectDirectMember(projectId, botUserId);
  if (!direct) {
    const effective = await client.getProjectMemberAll(projectId, botUserId);
    return { action: effective ? "inherited_skipped" : "not_found" };
  }
  const removed = await client.removeProjectMember(projectId, botUserId);
  return { action: removed ? "removed" : "not_found" };
}

async function ensureBotMember(
  client: ProjectConnectGitLab,
  projectId: number,
  botUserId: number,
): Promise<ProjectConnectStepResult> {
  const effective = await client.getProjectMemberAll(projectId, botUserId);
  if ((effective?.access_level ?? 0) >= DEVELOPER_ACCESS) return { action: "skipped" };
  const direct = await client.getProjectDirectMember(projectId, botUserId);
  const action: ProjectConnectStepAction = direct ? "updated" : "added";
  try {
    if (direct) await client.updateProjectMember(projectId, botUserId, DEVELOPER_ACCESS);
    else await client.addProjectMember(projectId, botUserId, DEVELOPER_ACCESS);
  } catch (error) {
    // A concurrent connect may have added the member first; the final state is
    // what matters, so fall through to the re-read instead of retrying.
    if (!(error instanceof GitLabRequestError && error.statusCode === 409)) throw error;
  }
  // GitLab answers 2xx even when the instance queues the change for admin
  // approval ("Request queued for administrator approval."), so the write's
  // response proves nothing. Only the effective level after the write does.
  const after = await client.getProjectMemberAll(projectId, botUserId);
  if ((after?.access_level ?? 0) >= DEVELOPER_ACCESS) return { action };
  return {
    action: "failed",
    error: "GitLab 未立即授予 Developer 权限（可能已排队等待管理员审批），请在 GitLab 中确认后重试",
  };
}

async function ensureHook(
  client: ProjectConnectGitLab,
  projectId: number,
  target: string,
  settings: ProjectConnectSettings,
): Promise<ProjectConnectStepResult> {
  const hooks = await client.listProjectHooks(projectId);
  const existing = findTargetHook(hooks, target);
  const required = Object.fromEntries(requiredHookEvents().map((event) => [event.field, true])) as Partial<GitLabProjectHookInput>;
  const input: GitLabProjectHookInput = {
    ...(existing ? preservedHookEvents(existing) : {}),
    ...required,
    url: target,
    enable_ssl_verification: webhookSslVerification(settings),
    ...(settings.webhookSecret ? { token: settings.webhookSecret } : {}),
  };
  if (existing) {
    // GitLab never returns a saved token, so the secret is rewritten on every
    // confirmed connect even when the event flags are already complete.
    await client.updateProjectHook(projectId, existing.id, input);
    if (hookIsDisabled(existing)) {
      // Updating does not clear GitLab's auto-disable; only a test delivery
      // does, and GitLab builds that delivery from the project's LATEST REAL
      // issue / note / commit, which this service would then act on (assign a
      // planning task, run a slash command). Firing it here would be a hidden
      // side effect, so the step reports the hook as still disabled and leaves
      // re-enabling to the operator in GitLab, where the replay is explicit.
      return {
        action: "failed",
        error: `Webhook 配置已更新，但它仍处于 GitLab 自动禁用状态（此前投递失败）。请确认 ${target} 可从 GitLab 访问后，在项目 Settings → Webhooks 中点击该 Hook 的 Test 以重新启用；注意 Test 会重放项目最新的 Issue / Note 事件`,
      };
    }
    return { action: "updated" };
  }
  try {
    // GitLab defaults a new hook to push_events=true; the bot ignores pushes,
    // so opt out on creation. Existing hooks keep whatever the project chose.
    await client.createProjectHook(projectId, { push_events: false, ...input });
    return { action: "created" };
  } catch (error) {
    if (error instanceof GitLabRequestError && (error.statusCode === 409 || error.statusCode === 422)) {
      const after = findTargetHook(await client.listProjectHooks(projectId), target);
      if (after) {
        await client.updateProjectHook(projectId, after.id, input);
        return { action: "updated" };
      }
    }
    throw error;
  }
}

const PRESERVED_HOOK_FLAGS = [
  "push_events",
  "tag_push_events",
  "job_events",
  "wiki_page_events",
  "deployment_events",
  "releases_events",
  "confidential_issues_events",
  "confidential_note_events",
  "merge_requests_events",
  "issues_events",
  "note_events",
  "pipeline_events",
] as const;

function preservedHookEvents(hook: GitLabProjectHook): Partial<GitLabProjectHookInput> {
  const preserved: Partial<GitLabProjectHookInput> = {};
  for (const flag of PRESERVED_HOOK_FLAGS) {
    if (typeof hook[flag] === "boolean") preserved[flag] = hook[flag];
  }
  return preserved;
}

export function summarizeError(error: unknown, redact: string[] = []): string {
  let summary: string;
  if (error instanceof GitLabRequestError) {
    if (error.statusCode === 429) summary = "GitLab 请求被限流，请稍后重试";
    else if (error.statusCode === 403) summary = "GitLab 拒绝了该操作（403），可能受成员审批或群组锁定限制";
    else summary = `GitLab 请求失败 ${error.statusCode}: ${gitlabMessage(error.message)}`;
  } else {
    summary = error instanceof Error ? error.message : String(error);
  }
  for (const secret of redact) {
    if (secret) summary = summary.split(secret).join("[redacted]");
  }
  return summary.length > 300 ? `${summary.slice(0, 297)}...` : summary;
}

function gitlabMessage(message: string): string {
  const body = message.replace(/^GitLab request failed \d+:\s*/, "");
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
    const text = parsed.message ?? parsed.error;
    if (typeof text === "string") return text;
    if (text && typeof text === "object") return JSON.stringify(text);
  } catch {
    // Plain-text body.
  }
  return body;
}
