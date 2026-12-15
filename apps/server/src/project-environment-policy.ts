export const PROJECT_ENVIRONMENT_MAX_KEYS = 32;
export const PROJECT_ENVIRONMENT_MAX_VALUE_BYTES = 4096;
export const PROJECT_ENVIRONMENT_MAX_TOTAL_BYTES = 16_384;

const PLATFORM_PREFIXES = [
  "ATE_", "AX_", "BROWSER_", "CI_", "CODEGRAPH_", "CODEX_", "COPILOT_", "CLAUDE_", "DOCKER_", "DYLD_", "GIT_",
  "GITLAB_", "GL_", "GLAB_", "LC_", "LD_", "NODE_REPL_", "OPENAI_", "ANTHROPIC_", "OPENCODE_", "PLAYWRIGHT_", "RTK_",
  "RUNNER_", "SELENIUM_", "SSH_", "SUBSTRATE_",
];

const STARTUP_KEYS = new Set([
  "ALL_PROXY", "BASH_ENV", "BASHOPTS", "CDPATH", "CI", "CONSTRUCTOR", "CURL_CA_BUNDLE",
  "ENV", "GCONV_PATH", "GLIBC_TUNABLES", "HOME", "HOSTNAME", "HTTP_PROXY", "HTTPS_PROXY", "IFS", "LANG",
  "LOGNAME", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS", "NODE_PATH", "NODE_VERSION", "NO_PROXY", "OLDPWD", "OPENSSL_CONF", "OPENSSL_MODULES",
  "PATH", "PERL5LIB", "PERL5OPT", "PROMPT_COMMAND", "PROTOTYPE", "PWD", "PYTHONHOME", "PYTHONPATH", "RUBYLIB",
  "RUBYOPT", "SHELL", "SHELLOPTS", "SSL_CERT_DIR", "SSL_CERT_FILE", "TERM", "TMPDIR", "USER", "YARN_VERSION", "__PROTO__",
]);

export function isProjectEnvironmentName(name: string): boolean {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name)) return false;
  const key = name.toUpperCase();
  return !STARTUP_KEYS.has(key) && !PLATFORM_PREFIXES.some(prefix => key.startsWith(prefix));
}

export function validateProjectEnvironment(values: Record<string, string>): boolean {
  if (!values || typeof values !== "object" || Array.isArray(values)) return false;
  const entries = Object.entries(values);
  if (entries.length > PROJECT_ENVIRONMENT_MAX_KEYS) return false;
  const keys = new Set<string>();
  let bytes = 0;
  for (const [name, value] of entries) {
    if (!isProjectEnvironmentName(name) || keys.has(name.toUpperCase()) ||
        typeof value !== "string" || value.includes("\0")) return false;
    keys.add(name.toUpperCase());
    const size = Buffer.byteLength(value);
    if (size > PROJECT_ENVIRONMENT_MAX_VALUE_BYTES) return false;
    bytes += size;
  }
  return bytes <= PROJECT_ENVIRONMENT_MAX_TOTAL_BYTES;
}
