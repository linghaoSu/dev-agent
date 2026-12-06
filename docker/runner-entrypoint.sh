#!/bin/sh
set -e

# Interactive commands allocate their PTY after this entrypoint. Keep setup
# outside the PTY from reading its input or writing to its screen.
webtty_startup=0
case "${1:-}:${2:-}:${3:-}" in
  sh:-lc:script\ -q\ /dev/null\ -c\ *|sh:-lc:\#\ ci-agent\ native\ terminal*) webtty_startup=1 ;;
esac

run_tool_setup() {
  if [ "$webtty_startup" = "1" ]; then
    "$@" </dev/null >/dev/null 2>&1
  else
    "$@"
  fi
}

setup_diagnostic() {
  if [ "$webtty_startup" = "1" ]; then
    printf '%s\r\n' "$1" >&2
  else
    printf '%s\n' "$1" >&2
  fi
}

normalize_agent() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

is_enabled() {
  value="$(normalize_agent "${1:-1}")"
  case "$value" in
    0 | false | no | off)
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

link_agent_config_dir() {
  source_dir="$1"
  target_path="$2"
  label="$3"

  if [ -z "$source_dir" ] || [ -z "$target_path" ]; then
    return 0
  fi

  mkdir -p "$source_dir"
  mkdir -p "$(dirname "$target_path")"

  if [ -L "$target_path" ]; then
    current_target="$(readlink "$target_path" 2>/dev/null || true)"
    if [ "$current_target" = "$source_dir" ]; then
      return 0
    fi
    rm -f "$target_path"
  elif [ -e "$target_path" ]; then
    if [ ! -d "$target_path" ] || ! rmdir "$target_path" 2>/dev/null; then
      setup_diagnostic "ci-agent runner: $label config path exists at $target_path; leaving it unchanged"
      return 0
    fi
  fi

  ln -s "$source_dir" "$target_path"
}


prepare_agent_config_links() {
  home_dir="${HOME:-/root}"

  link_agent_config_dir "${CODEX_HOME:-}" "$home_dir/.codex" "Codex"
  link_agent_config_dir "${CLAUDE_CONFIG_DIR:-}" "$home_dir/.claude" "Claude"
  link_agent_config_dir "${OPENCODE_CONFIG_DIR:-}" "$home_dir/.config/opencode" "opencode"
  link_agent_config_dir "${CURSOR_CONFIG_DIR:-}" "$home_dir/.cursor" "Cursor"
  # opencode keeps credentials under XDG_DATA_HOME (~/.local/share/opencode/
  # auth.json), not in its config dir. Park that data dir inside the single
  # mounted OPENCODE_CONFIG_DIR so one host mount carries both config and
  # login state, and the server can manage auth.json at a known path.
  if [ -n "${OPENCODE_CONFIG_DIR:-}" ]; then
    link_agent_config_dir "${OPENCODE_CONFIG_DIR}/data" "$home_dir/.local/share/opencode" "opencode data"
  fi
  # The image build wipes /root/.claude etc. so no build-time state leaks into
  # runtime. Without a mounted dir (CI smoke, ad-hoc `docker run`) the CLIs and
  # `rtk init -g` still expect the home paths to exist.
  mkdir -p "$home_dir/.codex" "$home_dir/.claude" "$home_dir/.cursor" "$home_dir/.config/opencode" "$home_dir/.local/share/opencode"

  # Cursor stores browser-login tokens under XDG_CONFIG_HOME/cursor/auth.json.
  # Keep that state inside the same single credential mount as cli-config.json.
  if [ "$(normalize_agent "${CI_AGENT_RUNNER_AGENT:-}")" = "cursor" ] && [ -n "${CURSOR_CONFIG_DIR:-}" ]; then
    export XDG_CONFIG_HOME="$CURSOR_CONFIG_DIR"
  fi
}

rtk_init_for_agent() {
  agent="$(normalize_agent "$1")"
  case "$agent" in
    claude | claude-code | copilot | github-copilot)
      rtk init -g
      ;;
    codex | openai-codex)
      rtk init -g --codex
      ;;
    gemini | gemini-cli)
      rtk init -g --gemini
      ;;
    cursor | windsurf | pi)
      rtk init -g --agent "$agent"
      ;;
    cline | roo | roo-code)
      rtk init --agent cline
      ;;
    kilocode | kilo-code | kilo)
      rtk init --agent kilocode
      ;;
    antigravity | google-antigravity)
      rtk init --agent antigravity
      ;;
    hermes)
      rtk init --agent hermes
      ;;
    opencode)
      printf '%s\n' "ci-agent runner: RTK has no documented opencode init target; skipping RTK init" >&2
      ;;
    "")
      printf '%s\n' "ci-agent runner: CI_AGENT_RUNNER_AGENT is not set; skipping RTK init" >&2
      ;;
    *)
      printf '%s\n' "ci-agent runner: unsupported RTK agent '$agent'; skipping RTK init" >&2
      ;;
  esac
}

codegraph_target_for_agent() {
  agent="$(normalize_agent "$1")"
  case "$agent" in
    claude | claude-code)
      printf '%s' "claude"
      ;;
    codex | openai-codex)
      printf '%s' "codex"
      ;;
    opencode)
      printf '%s' "opencode"
      ;;
    *)
      return 1
      ;;
  esac
}

codegraph_install_for_agent() {
  if ! target="$(codegraph_target_for_agent "$1")"; then
    agent="$(normalize_agent "$1")"
    if [ -z "$agent" ]; then
      setup_diagnostic "ci-agent runner: CI_AGENT_RUNNER_AGENT is not set; skipping CodeGraph install"
    else
      setup_diagnostic "ci-agent runner: unsupported CodeGraph agent '$agent'; skipping CodeGraph install"
    fi
    return 0
  fi

  if ! command -v codegraph >/dev/null 2>&1; then
    setup_diagnostic "ci-agent runner: codegraph is not installed"
    return 0
  fi

  run_tool_setup codegraph install --target="$target" --location=global --yes ||
    setup_diagnostic "ci-agent runner: codegraph install failed; continuing without codegraph"
}

# The AX image copies this entrypoint under a distinct filename. Its native
# batch launch has already staged the private credential home.
if [ "${0##*/}" = "ax-native-codegraph-install" ]; then
  if [ -n "${HOME:-}" ] && is_enabled "${CODEGRAPH_INSTALL_ENABLED:-1}"; then
    case "${CI_AGENT_RUNNER_AGENT:-codex}" in
      codex)
        if [ "${CODEX_HOME:-}" = "$HOME/.codex" ]; then codegraph_install_for_agent codex; fi
        ;;
      claude)
        if [ "${CLAUDE_CONFIG_DIR:-}" = "$HOME/.claude" ]; then codegraph_install_for_agent claude; fi
        ;;
      opencode)
        if [ "${XDG_CONFIG_HOME:-}" = "$HOME/.config" ]; then codegraph_install_for_agent opencode; fi
        ;;
    esac
  fi
  exit 0
fi

# Mounted credential/config dirs must resolve to the agents' home paths before
# ANY agent tooling runs — RTK writes into ~/.claude, and auth probes disable
# the CodeGraph step this used to hang off.
prepare_agent_config_links

if is_enabled "${RTK_INIT_ENABLED:-1}"; then
  if ! command -v rtk >/dev/null 2>&1; then
    setup_diagnostic "ci-agent runner: rtk is not installed"
    exit 127
  fi
  # RTK is an optimisation for the agent's shell output; a failed init must not
  # take the task down with it.
  run_tool_setup rtk_init_for_agent "${CI_AGENT_RUNNER_AGENT:-}" ||
    setup_diagnostic "ci-agent runner: rtk init failed; continuing without RTK"
fi

if is_enabled "${CODEGRAPH_INSTALL_ENABLED:-1}"; then
  codegraph_install_for_agent "${CI_AGENT_RUNNER_AGENT:-}"
fi

# 代理令牌以只读文件交付（server 在 enforce + 新镜像 + ephemeral 容器下挂载它），
# 令牌值因此不进容器的 Config.Env。两条契约不变量：
#   1. server 保证 CI_AGENT_PROXY_TOKEN_FILE 出现在 env 中 ⟺ 该文件已成功落盘；
#   2. 文件缺失/不可读时这里绝不触碰任何既有 env——旧 server + 新镜像的兼容前提。
export_proxy_token() {
  file="${CI_AGENT_PROXY_TOKEN_FILE:-}"
  name="${CI_AGENT_PROXY_TOKEN_ENV:-}"
  [ -n "$file" ] && [ -n "$name" ] && [ -r "$file" ] || return 0
  case "$name" in *[!A-Z_]*) return 0 ;; esac
  # 关掉本函数内的 xtrace 再碰令牌值：调用方开了 `sh -x` / `set -x` 的话，读取与
  # export 两行都会把明文打到 stderr，而 stderr 正是任务日志采集的来源。
  # 先存原状态，函数返回前逐字恢复。
  __proxy_token_xtrace="$-"
  set +x
  value="$(cat "$file" 2>/dev/null)"
  if [ -n "$value" ]; then
    export "$name=$value"
  fi
  value=""
  unset value
  case "$__proxy_token_xtrace" in *x*) set -x ;; esac
  unset __proxy_token_xtrace
}
export_proxy_token

export_cursor_api_key() {
  [ "$(normalize_agent "${CI_AGENT_RUNNER_AGENT:-}")" = "cursor" ] || return 0
  file="${CURSOR_CONFIG_DIR:-}/api-key"
  [ -n "${CURSOR_CONFIG_DIR:-}" ] && [ -r "$file" ] || return 0
  __cursor_key_xtrace="$-"
  set +x
  value="$(cat "$file" 2>/dev/null)"
  if [ -n "$value" ]; then
    export CURSOR_API_KEY="$value"
  fi
  value=""
  unset value
  case "$__cursor_key_xtrace" in *x*) set -x ;; esac
  unset __cursor_key_xtrace
}
export_cursor_api_key

exec "$@"
