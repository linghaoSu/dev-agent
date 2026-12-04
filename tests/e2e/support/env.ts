// Reads and validates the environment variables the e2e suite needs.
//
// The e2e stack (deploy/docker-compose.e2e.yml) and scripts/e2e-run.sh are
// responsible for actually exporting these; this module only fails fast
// with a readable message when something required is missing, instead of
// letting individual test files throw confusing fetch/auth errors deep
// inside a scenario.

import { announceInactiveGates } from "./gates.ts";
// Only mock (fake-codex) remains: the real-agent mode was removed in the
// consolidation phase. The type and the `mode` argument of taskTimeout /
// pollBudget are kept so call sites stay unchanged.
export type E2eMode = "mock";

export interface E2eEnv {
  /** Base URL of the e2e server API, e.g. http://127.0.0.1:18787 */
  baseUrl: string;
  /** GitLab instance root, e.g. https://gitlab.com */
  gitlabUrl: string;
  /** Independently configured GitLab identity for a disposable project. */
  projectId: number;
  sandboxPath: string;
  /**
   * Bot account token (same production bot as GITLAB_FE_PR_TOKEN). Used for
   * MR/branch/reviewer operations that must appear to come from the bot
   * (e.g. self-assigning as reviewer to trigger shouldConsiderBotSelfReviewTask).
   */
  botToken: string;
  /**
   * Non-bot driver account token. Required for slash commands and issue
   * assignment: the webhook handler discards the bot's own note/issue
   * events (packages/gitlab/src/webhook.ts:273,508 style checks against
   * config.botUsername), so those actions must originate from a different
   * GitLab user.
   */
  driverToken: string;
  /**
   * The bot's GitLab username (matches GITLAB_FE_PR_TOKEN_NAME in the e2e
   * compose stack, apps/server/src/config.ts config.botUsername). Optional
   * since scenarios can also resolve it via GitLab's `/user` endpoint, but
   * exporting it explicitly avoids one extra API round-trip per scenario.
   */
  botUsername: string;
  /** Always "mock" (fake-codex executable); the real-agent mode was removed. */
  mode: E2eMode;
  /**
   * GitLab webhook secret (apps/server/src/config.ts config.webhookSecret,
   * env var GITLAB_WEBHOOK_SECRET). Optional here: only negative.e2e.ts's
   * "invalid webhook secret" scenario needs it, and that scenario skips
   * itself (rather than failing the whole suite) when it's not exported.
   */
  webhookSecret?: string;
  /**
   * Fixed git commit identity the server configures for agent-driven
   * commits (apps/server/src/config.ts CI_AGENT_GIT_USER_NAME/EMAIL,
   * apps/server/src/workspace.ts:255-258 configureLocalGitIdentity).
   * Optional: regression #9's commit-identity scenario skips itself if
   * these aren't exported. deploy/docker-compose.e2e.yml:68-69 defaults
   * them to demo-e2e-bot / ...@example.invalid.
   */
  agentGitUserName?: string;
  agentGitUserEmail?: string;
  /**
   * Optional token for a GitLab account with *less than* Developer (30)
   * access on the sandbox project — a Guest member or a plain non-member.
   *
   * Required by negative.e2e.ts's developer-access gate scenario and by
   * nothing else. It CANNOT be `driverToken`: the driver is the account that
   * issues every real `/fix` and `/plan approve` in this suite, so it is by
   * construction >= Developer and `authorizeWriteSlashCommand`
   * (apps/server/src/http/gitlab-webhook.ts) always lets it through — the rejection
   * note the scenario waits for is then never posted. See docs/e2e-testing.md
   * §3.1 R4. When unset, that one scenario skips itself.
   */
  guestToken?: string;
}

/**
 * Per-wait timeout budgets, by what is being waited on.
 *
 * WHY THIS EXISTS (do not re-inline `timeoutMs: 120_000`): one named budget
 * per kind of wait keeps every call site consistent and lets the ceiling be
 * checked in one place (tests/e2e-poll-budget.test.ts).
 *
 * Every value must stay strictly *below* vitest's testTimeout
 * (tests/e2e/vitest.config.ts: 180s). A wait budget at or above the test
 * timeout gets killed by vitest with a bare "timeout" and none of
 * waitForTask's diagnostics (last-seen task + recent logs).
 */
export type TaskWaitKind =
  /** Webhook accepted -> task row exists. Server-side only, agent not involved. */
  | "enqueue"
  /** A single agent turn runs to completion (review, plan, fix). */
  | "completion"
  /** Agent turn + git push + Draft MR creation (plan-approved implementation). */
  | "longCompletion"
  /** Plan artifact written and its plannotator URL resolved. */
  | "approvalReady";

const TASK_TIMEOUTS: Record<E2eMode, Record<TaskWaitKind, number>> = {
  // Ceiling 180s (vitest testTimeout).
  mock: {
    enqueue: 30_000,
    completion: 120_000,
    longCompletion: 150_000,
    approvalReady: 60_000,
  },
};

/**
 * The wait budget for `kind`. Use this everywhere instead of a literal
 * `timeoutMs`.
 */
export function taskTimeout(mode: E2eMode, kind: TaskWaitKind): number {
  return TASK_TIMEOUTS[mode][kind];
}

const REQUIRED_VARS: readonly string[] = [
  "GITLAB_URL",
  "E2E_DRIVER_TOKEN",
];

/**
 * Resolves a value from the first of several env var names that is set and
 * non-empty. Used because this suite's variable names (E2E_BASE_URL,
 * E2E_PROJECT_ID, E2E_BOT_TOKEN, per the issue #65 task spec) have natural
 * aliases already established by deploy/e2e.env.example and
 * scripts/e2e-preflight.sh (PUBLIC_BASE_URL, E2E_GITLAB_PROJECT_ID,
 * GITLAB_FE_PR_TOKEN) — accepting either avoids forcing scripts/e2e-run.sh
 * to duplicate every variable under two names.
 */
function firstDefined(source: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = source[name];
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
}

export function loadE2eEnv(source: NodeJS.ProcessEnv = process.env): E2eEnv {
  const missing = REQUIRED_VARS.filter((name) => !source[name] || source[name] === "");
  const baseUrl = firstDefined(source, "E2E_BASE_URL", "PUBLIC_BASE_URL");
  const projectIdRaw = firstDefined(source, "E2E_PROJECT_ID", "E2E_GITLAB_PROJECT_ID");
  const botToken = firstDefined(source, "E2E_BOT_TOKEN", "GITLAB_FE_PR_TOKEN");
  const sandboxPath = source["E2E_GITLAB_PROJECT_PATH"];
  if (!baseUrl) missing.push("E2E_BASE_URL (or PUBLIC_BASE_URL)");
  if (!projectIdRaw) missing.push("E2E_PROJECT_ID (or E2E_GITLAB_PROJECT_ID)");
  if (!botToken) missing.push("E2E_BOT_TOKEN (or GITLAB_FE_PR_TOKEN)");
  if (!sandboxPath?.trim()) missing.push("E2E_GITLAB_PROJECT_PATH");

  if (missing.length > 0) {
    throw new Error(
      `e2e environment is missing required variable(s): ${missing.join(", ")}. ` +
        "Run scripts/e2e-run.sh (which exports these from deploy/e2e.env.<mode>) " +
        "rather than invoking vitest directly, or export them manually before running.",
    );
  }

  const projectId = Number(projectIdRaw);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error(
      `E2E_PROJECT_ID/E2E_GITLAB_PROJECT_ID must be a positive integer GitLab project id, got: ${JSON.stringify(projectIdRaw)}`,
    );
  }

  const modeRaw = source["E2E_MODE"];
  const mode: E2eMode = "mock";
  if (modeRaw !== undefined && modeRaw !== "mock") {
    throw new Error(`E2E_MODE must be "mock" if set (the real-agent mode was removed), got: ${JSON.stringify(modeRaw)}`);
  }

  const resolved = {
    baseUrl: stripTrailingSlash(baseUrl!),
    gitlabUrl: stripTrailingSlash(source["GITLAB_URL"]!),
    projectId,
    sandboxPath: sandboxPath!,
    botToken: botToken!,
    driverToken: source["E2E_DRIVER_TOKEN"]!,
    // Reads GITLAB_FE_PR_TOKEN_NAME like apps/server/src/config.ts, so scenarios
    // resolve the same bot identity the server does.
    botUsername: source["E2E_BOT_USERNAME"] || source["GITLAB_FE_PR_TOKEN_NAME"] || "labmate",
    mode,
    webhookSecret: source["GITLAB_WEBHOOK_SECRET"] || undefined,
    agentGitUserName: source["CI_AGENT_GIT_USER_NAME"] || undefined,
    agentGitUserEmail: source["CI_AGENT_GIT_USER_EMAIL"] || undefined,
    guestToken: source["E2E_GUEST_TOKEN"] || undefined,
  };

  // Announce regression guards that cannot run under this environment.
  // A gate whose key is absent skips green in vitest, so without this the
  // only signal is a line nobody reads. Runtime — not just the static check
  // in tests/e2e-select.test.ts — because a key can be declared provisioned
  // and still fail to reach this process.
  announceInactiveGates(resolved);

  return resolved;
}

function stripTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}
