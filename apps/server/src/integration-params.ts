/**
 * Integration parameters: deployment-configured key prefixes that mark an env
 * var or an issue / MR description line as an integration-test input
 * (prompt-skill-separation-plan §3.1).
 *
 * The shell no longer knows any stack's naming convention. A deployment opts
 * in with `INTEGRATION_PARAM_PREFIXES` (e.g. `VUE_APP_,BACKEND_TEST_`); with
 * no prefixes configured nothing is detected, redacted, or rendered.
 */
export const DEFAULT_INTEGRATION_PARAM_PREFIXES: readonly string[] = [];

export function matchesIntegrationPrefix(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => prefix !== "" && key.startsWith(prefix));
}

/** Env entries that make integration validation mandatory: a matching key with a non-blank value. */
export function hasIntegrationParams(
  env: Record<string, string> | undefined,
  prefixes: readonly string[],
): boolean {
  return Object.entries(env ?? {}).some(([key, value]) => matchesIntegrationPrefix(key, prefixes) && value.trim() !== "");
}

/** Prompt wording for the prefix list, e.g. `VUE_APP_* or BACKEND_TEST_*`. */
export function renderPrefixList(prefixes: readonly string[]): string {
  return prefixes.filter((prefix) => prefix !== "").map((prefix) => `${prefix}*`).join(" or ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches one `KEY=value` line in an issue / MR description whose key carries
 * an integration prefix. Group 1 is everything up to and including `=`,
 * group 2 is the raw value. `undefined` when no prefix is configured: an empty
 * alternation would match every assignment-shaped line.
 */
export function integrationDescriptionLinePattern(prefixes: readonly string[]): RegExp | undefined {
  const alternatives = prefixes.filter((prefix) => prefix !== "").map(escapeRegExp);
  if (alternatives.length === 0) {
    return undefined;
  }
  // `*` rather than `+`: a prefix may be a complete key such as `API_TEST_TOKEN`.
  return new RegExp(`^(\\s*(?:[-*]\\s+)?(?:export\\s+)?(?:${alternatives.join("|")})[A-Za-z0-9_]*\\s*=\\s*)(.*)$`);
}

/**
 * Substring, not word-bounded: compact names such as `APIKEY`, `AUTHORIZATION`
 * or `ACCESSKEY` must count too. A false positive only hides a value; a false
 * negative sends a secret to the model.
 */
const SECRET_KEY_PATTERN = /TOKEN|AUTH|SECRET|PASS(?:WORD|WD)?|KEY|COOKIE|CREDENTIAL|SESSION|PRIVATE|SIGNATURE/i;

/**
 * Env keys the runner itself owns. An integration parameter must never
 * override them: they carry the task's GitLab credential, the git hook
 * protection, credential dirs and the browser stack.
 */
const RESERVED_KEY_PATTERN = /^(?:GITLAB_|GL_|GIT_|CODEX_|CLAUDE_|OPENCODE_|CURSOR_|ANTHROPIC_|OPENAI_|SELENIUM_|BROWSER_|AGENT_|CI_AGENT_|PNPM_|NPM_CONFIG_|CODEGRAPH_|RTK_|HOME$|PATH$)/;

export function isReservedRunnerEnvKey(key: string): boolean {
  return RESERVED_KEY_PATTERN.test(key);
}

/** The values of secret-looking integration parameters, for the task redactor. */
export function secretIntegrationValues(params: Record<string, string> | undefined): string[] {
  return Object.entries(params ?? {})
    .filter(([key, value]) => isSecretIntegrationKey(key) && value.trim() !== "")
    .map(([, value]) => value);
}

/** Whether an integration parameter's value must never be rendered into a prompt. */
export function isSecretIntegrationKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/**
 * The non-secret integration parameters present in runner env, as prompt text.
 * Secret-looking keys are listed by NAME only so the agent knows they exist.
 */
export function renderIntegrationEnvironment(
  env: Record<string, string> | undefined,
  prefixes: readonly string[],
): string | undefined {
  const entries = Object.entries(env ?? {})
    .filter(([key, value]) => matchesIntegrationPrefix(key, prefixes) && value.trim() !== "")
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return undefined;
  }
  const visible = entries.filter(([key]) => !isSecretIntegrationKey(key));
  const secret = entries.filter(([key]) => isSecretIntegrationKey(key));
  return [
    "Available integration parameters:",
    ...visible.map(([key, value]) => `${key}=${value}`),
    ...(secret.length > 0
      ? [`Also set in env (secret, value not shown — never print it): ${secret.map(([key]) => key).join(", ")}`]
      : []),
  ].join("\n");
}
