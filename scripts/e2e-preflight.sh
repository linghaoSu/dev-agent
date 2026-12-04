#!/bin/sh
# Preflight checks for the fe-agent e2e verification stack (issue #65).
#
# Usage: scripts/e2e-preflight.sh --mode mock [--env-file PATH]
#
# Every check prints a human-readable reason on failure and the script exits
# non-zero on the first hard failure (fail-fast) so callers (e2e-up.sh, CI)
# can surface a clear message.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT_DIR"

MODE=""
ENV_FILE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

# mock is the only mode (the real-agent mode was removed).
if [ "$MODE" != "mock" ]; then
  echo "Usage: $0 --mode mock [--env-file PATH]" >&2
  exit 1
fi

if [ -z "$ENV_FILE" ]; then
  ENV_FILE="deploy/e2e.env.$MODE"
fi

fail() {
  echo "PREFLIGHT FAILED: $1" >&2
  exit 1
}

ok() {
  echo "[ok] $1"
}

# ---------------------------------------------------------------------------
# 1. env file exists
# ---------------------------------------------------------------------------
if [ ! -f "$ENV_FILE" ]; then
  fail "env file not found: $ENV_FILE (copy from deploy/e2e.env.example)"
fi
ok "env file present: $ENV_FILE"

# ---------------------------------------------------------------------------
# 2. OAuth vars must never appear in the env file (would enable userAuth and
#    break Bearer-token-only auth semantics for this stack).
# ---------------------------------------------------------------------------
for forbidden in GITLAB_OAUTH_CLIENT_ID GITLAB_OAUTH_CLIENT_SECRET GITLAB_USER_TOKEN_ENCRYPTION_KEY; do
  if grep -Eq "^${forbidden}=" "$ENV_FILE"; then
    fail "$forbidden must not be set in $ENV_FILE (would enable userAuth; the e2e stack must run unauthenticated)"
  fi
done
ok "OAuth variables absent from env file"

# ---------------------------------------------------------------------------
# Load the env file into this shell (values used by later checks). Only
# simple KEY=VALUE lines are honored; comments and blanks are skipped.
# ---------------------------------------------------------------------------
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

require_var() {
  name="$1"
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    fail "required variable is empty: $name (in $ENV_FILE)"
  fi
}

for var in \
  DATABASE_URL \
  GITLAB_URL \
  GITLAB_FE_PR_TOKEN \
  GITLAB_FE_PR_TOKEN_NAME \
  GITLAB_WEBHOOK_SECRET \
  PUBLIC_BASE_URL \
  E2E_DRIVER_TOKEN \
  E2E_GITLAB_PROJECT_ID \
  E2E_GITLAB_PROJECT_PATH \
  E2E_WEBHOOK_URL \
  WORKSPACE_ROOT \
  CODEX_HOME_HOST \
  CLAUDE_CONFIG_HOST \
  OPENCODE_CONFIG_HOST
do
  require_var "$var"
done
ok "required variables are non-empty"

# ---------------------------------------------------------------------------
# 3. Ports 18787 / 18080 must be free; production ports 8080/8787 should
#    still be alive (sanity check we're not accidentally targeting prod).
# ---------------------------------------------------------------------------
port_in_use() {
  port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[.:]${port}\$"
    return $?
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  # Neither tool available: fall back to a TCP connect probe.
  if command -v curl >/dev/null 2>&1; then
    curl -s -o /dev/null --connect-timeout 2 "http://127.0.0.1:${port}/" && return 0
    return 1
  fi
  return 1
}

E2E_SERVER_PORT="${E2E_SERVER_PORT:-18787}"
E2E_WEB_PORT="${E2E_WEB_PORT:-18080}"

# A port held by our own compose project is fine: e2e-up.sh is idempotent
# (`compose up -d` reuses the running stack), so a previous run's stack does
# not count as a conflict — only a foreign listener does.
port_owned_by_project() {
  port="$1"
  command -v docker >/dev/null 2>&1 || return 1
  docker ps --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-fe-agent-e2e}" \
    --format '{{.Ports}}' 2>/dev/null | grep -q ":${port}->"
}

check_port() {
  port="$1"; label="$2"
  if ! port_in_use "$port"; then
    return 0
  fi
  if port_owned_by_project "$port"; then
    ok "$label port $port is held by the existing ${COMPOSE_PROJECT_NAME:-fe-agent-e2e} stack (reused)"
    return 0
  fi
  fail "$label port $port is already in use on this host by a foreign process"
}

check_port "$E2E_SERVER_PORT" "e2e server"
check_port "$E2E_WEB_PORT" "e2e web"
ok "e2e ports $E2E_SERVER_PORT/$E2E_WEB_PORT are free or owned by the e2e stack"

if command -v curl >/dev/null 2>&1; then
  if curl -s -o /dev/null --connect-timeout 2 http://127.0.0.1:8787/healthz; then
    ok "production server port 8787 still alive (sanity check)"
  else
    echo "[warn] could not reach production server on 8787; continuing (non-fatal)" >&2
  fi
fi

# ---------------------------------------------------------------------------
# 4. PUBLIC_BASE_URL hostname must be externally reachable per
#    apps/server/src/plan-artifacts.ts validatePublicPlanUrl.
# ---------------------------------------------------------------------------
public_base_hostname=$(printf '%s' "$PUBLIC_BASE_URL" | sed -E 's#^[a-zA-Z]+://##; s#[:/].*$##')
case "$public_base_hostname" in
  localhost|server|redis|postgres)
    fail "PUBLIC_BASE_URL hostname '$public_base_hostname' is not externally reachable"
    ;;
  127.*|::1)
    fail "PUBLIC_BASE_URL hostname '$public_base_hostname' is not externally reachable"
    ;;
esac
if [ -z "$public_base_hostname" ]; then
  fail "PUBLIC_BASE_URL is not a valid URL: $PUBLIC_BASE_URL"
fi
ok "PUBLIC_BASE_URL hostname '$public_base_hostname' looks externally reachable"

# ---------------------------------------------------------------------------
# 5. GitLab API checks (require curl).
# ---------------------------------------------------------------------------
if ! command -v curl >/dev/null 2>&1; then
  fail "curl is required for GitLab API preflight checks"
fi

gitlab_api() {
  token="$1"
  path="$2"
  curl -sS -f -H "PRIVATE-TOKEN: $token" "${GITLAB_URL%/}/api/v4${path}"
}

driver_user_json=$(gitlab_api "$E2E_DRIVER_TOKEN" "/user") || fail "E2E_DRIVER_TOKEN failed to authenticate against $GITLAB_URL/api/v4/user"
driver_username=$(printf '%s' "$driver_user_json" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{console.log(JSON.parse(d).username||"")}catch{console.log("")}})')
if [ -z "$driver_username" ]; then
  fail "could not parse username from E2E_DRIVER_TOKEN /user response"
fi
if [ "$driver_username" = "$GITLAB_FE_PR_TOKEN_NAME" ]; then
  fail "E2E_DRIVER_TOKEN resolves to the bot account ($driver_username); it must be a distinct, non-bot account"
fi
ok "E2E_DRIVER_TOKEN authenticates as non-bot user '$driver_username'"

bot_user_json=$(gitlab_api "$GITLAB_FE_PR_TOKEN" "/user") || fail "GITLAB_FE_PR_TOKEN failed to authenticate against $GITLAB_URL/api/v4/user"
bot_username=$(printf '%s' "$bot_user_json" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{console.log(JSON.parse(d).username||"")}catch{console.log("")}})')
if [ "$bot_username" != "$GITLAB_FE_PR_TOKEN_NAME" ]; then
  fail "GITLAB_FE_PR_TOKEN authenticates as '$bot_username', expected GITLAB_FE_PR_TOKEN_NAME='$GITLAB_FE_PR_TOKEN_NAME'"
fi
ok "GITLAB_FE_PR_TOKEN authenticates as expected bot user '$bot_username'"

project_json=$(gitlab_api "$E2E_DRIVER_TOKEN" "/projects/${E2E_GITLAB_PROJECT_ID}") || fail "could not fetch project $E2E_GITLAB_PROJECT_ID via E2E_DRIVER_TOKEN"
project_check=$(printf '%s' "$project_json" | node -e '
let d="";process.stdin.on("data",c=>d+=c);
process.stdin.on("end",()=>{
  try {
    const p = JSON.parse(d);
    console.log(JSON.stringify({
      path: p.path_with_namespace || "",
      access: (p.permissions && ((p.permissions.project_access && p.permissions.project_access.access_level) ?? (p.permissions.group_access && p.permissions.group_access.access_level))) ?? 0,
    }));
  } catch {
    console.log(JSON.stringify({ path: "", access: 0 }));
  }
});
')
project_path=$(printf '%s' "$project_check" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{console.log(JSON.parse(d).path)})')
project_access=$(printf '%s' "$project_check" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{console.log(JSON.parse(d).access)})')

if [ "$project_path" != "$E2E_GITLAB_PROJECT_PATH" ]; then
  fail "project $E2E_GITLAB_PROJECT_ID path is '$project_path', expected '$E2E_GITLAB_PROJECT_PATH'"
fi
# GitLab access levels: Maintainer=40, Owner=50.
if [ "$project_access" -lt 40 ] 2>/dev/null; then
  fail "E2E_DRIVER_TOKEN has insufficient access (level $project_access) on project $E2E_GITLAB_PROJECT_PATH; need Maintainer(40)+"
fi
ok "project $E2E_GITLAB_PROJECT_PATH confirmed with Maintainer+ access"

# ---------------------------------------------------------------------------
# 6. No unmanaged hooks pointing at the production server (safety net against
#    misconfiguration accidentally wiring e2e traffic to prod, or vice versa).
# ---------------------------------------------------------------------------
hooks_json=$(gitlab_api "$E2E_DRIVER_TOKEN" "/projects/${E2E_GITLAB_PROJECT_ID}/hooks") || fail "could not list hooks on project $E2E_GITLAB_PROJECT_ID"
manifest_hook_id=""
if [ -f ".e2e/hook.json" ]; then
  manifest_hook_id=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(".e2e/hook.json","utf8")).id||"")}catch{console.log("")}')
fi
bad_hooks=$(printf '%s' "$hooks_json" | node -e '
let d="";process.stdin.on("data",c=>d+=c);
process.stdin.on("end",()=>{
  try {
    const hooks = JSON.parse(d);
    const managedId = process.argv[1] || "";
    const bad = hooks.filter(h => {
      const url = String(h.url || "");
      const isProdLike = /:8787\b/.test(url) || (/172\.30\.120\.120/.test(url) && !/:18787\b/.test(url));
      return isProdLike && String(h.id) !== String(managedId);
    });
    console.log(JSON.stringify(bad.map(h => ({ id: h.id, url: h.url }))));
  } catch {
    console.log("[]");
  }
});
' "$manifest_hook_id")
if [ "$bad_hooks" != "[]" ]; then
  fail "found unmanaged hook(s) on project $E2E_GITLAB_PROJECT_ID pointing at what looks like production: $bad_hooks"
fi
ok "no unmanaged hooks pointing at production found"

# ---------------------------------------------------------------------------
# 7. fake-codex checks (mock is the only mode).
# ---------------------------------------------------------------------------
if [ -z "${CODEX_EXECUTABLE_HOST:-}" ]; then
  fail "mock mode requires CODEX_EXECUTABLE_HOST to point at a fake-codex executable"
fi
if [ ! -f "$CODEX_EXECUTABLE_HOST" ]; then
  fail "CODEX_EXECUTABLE_HOST does not exist: $CODEX_EXECUTABLE_HOST"
fi
if [ ! -x "$CODEX_EXECUTABLE_HOST" ]; then
  fail "CODEX_EXECUTABLE_HOST is not executable: $CODEX_EXECUTABLE_HOST"
fi
ok "mock mode: fake codex executable present and executable ($CODEX_EXECUTABLE_HOST)"

echo "PREFLIGHT OK (mode=$MODE, env=$ENV_FILE)"
