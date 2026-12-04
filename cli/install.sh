#!/bin/sh
set -eu

# Pinned only through CI_AGENT_INSTALL_VERSION; otherwise the server's current
# release is read from <server>/cli/VERSION, so this script does not go stale
# when a newer web image replaces the release it was copied with.
release_version=${CI_AGENT_INSTALL_VERSION:-}
server=${CI_AGENT_SERVER:-}
install_dir=${CI_AGENT_INSTALL_DIR:-"$HOME/.local/bin"}
connection=
task_id=
session_token=${CI_AGENT_SESSION_TOKEN:-}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --server)
      [ "$#" -ge 2 ] || { printf '%s\n' '--server needs a URL.' >&2; exit 1; }
      server=$2
      shift 2
      ;;
    --attach|--connect)
      [ "$#" -ge 2 ] && [ -z "$connection" ] || { printf '%s\n' 'Choose one --attach or --connect task ID.' >&2; exit 1; }
      connection=${1#--}
      task_id=$2
      case "$task_id" in
        ''|*[!A-Za-z0-9_-]*) printf '%s\n' 'Invalid task ID.' >&2; exit 1 ;;
      esac
      [ "${#task_id}" -le 128 ] || { printf '%s\n' 'Invalid task ID.' >&2; exit 1; }
      shift 2
      ;;
    --token)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { printf '%s\n' '--token needs a Session token.' >&2; exit 1; }
      session_token=$2
      shift 2
      ;;
    --help|-h)
      printf '%s\n' 'Usage: sh install.sh --server <HTTP(S) server URL> [--attach <task-id> | --connect <task-id>]' \
        "Installs the server's current ci-agent release into ~/.local/bin (CI_AGENT_INSTALL_DIR overrides it;" \
        'CI_AGENT_INSTALL_VERSION pins a release). For a writable Session, export CI_AGENT_SESSION_TOKEN with --attach;' \
        '--token <Session token> also works but leaves the token in process listings and shell history.'
      exit 0
      ;;
    *) printf '%s\n' 'Unknown installer argument.' >&2; exit 1 ;;
  esac
done
if [ -n "$session_token" ]; then
  [ "$connection" = attach ] && [ "${#session_token}" -le 4096 ] || { printf '%s\n' 'A Session token requires --attach.' >&2; exit 1; }
  if printf '%s' "$session_token" | LC_ALL=C grep '[[:space:][:cntrl:]]' >/dev/null 2>&1; then
    printf '%s\n' 'Invalid Session token.' >&2
    exit 1
  fi
fi
case "$server" in
  http://?*|https://?*) ;;
  *) printf '%s\n' 'Provide --server with an absolute HTTP(S) URL.' >&2; exit 1 ;;
esac
case "$server" in
  *'@'*|*'?'*|*'#'*) printf '%s\n' 'Server URL must not contain credentials, query or fragment.' >&2; exit 1 ;;
esac
if printf '%s' "$server" | LC_ALL=C grep '[[:space:][:cntrl:]]' >/dev/null 2>&1; then
  printf '%s\n' 'Server URL must not contain whitespace or control characters.' >&2
  exit 1
fi
while [ "${server%/}" != "$server" ]; do server=${server%/}; done
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) target=darwin_arm64 ;;
  Darwin/x86_64) target=darwin_amd64 ;;
  Linux/x86_64|Linux/amd64) target=linux_amd64 ;;
  Linux/aarch64|Linux/arm64) target=linux_arm64 ;;
  *) printf '%s\n' 'Supported platforms: macOS arm64/x86_64 and Linux x86_64/arm64.' >&2; exit 1 ;;
esac
for required in curl tar mktemp awk; do
  command -v "$required" >/dev/null 2>&1 || { printf '%s\n' "Required command unavailable: $required" >&2; exit 1; }
done
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    printf '%s\n' 'sha256sum or shasum is required.' >&2
    return 1
  fi
}
download() {
  curl --fail --silent --show-error --proto '=http,https' --max-redirs 0 \
    --connect-timeout 10 --max-time 120 --max-filesize "$3" --output "$2" "$1"
}
mkdir -p "$install_dir"
if [ -d "$install_dir/ci-agent" ]; then
  printf '%s\n' 'Installation target is a directory; it was not changed.' >&2
  exit 1
fi
work_dir=$(mktemp -d "$install_dir/.ci-agent-install.XXXXXX")
trap 'rm -rf "$work_dir"' 0
trap 'exit 1' HUP INT TERM
valid_version() {
  printf '%s\n' "$1" | LC_ALL=C awk '
    length($0) > 64 || $0 !~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/ { exit 1 }
    END { if (NR != 1) exit 1 }
  '
}
if [ -z "$release_version" ]; then
  download "$server/cli/VERSION" "$work_dir/VERSION" 128 || {
    printf '%s\n' 'This server does not offer the ci-agent command line (no /cli/VERSION).' >&2
    exit 1
  }
  release_version=$(head -n 1 "$work_dir/VERSION")
fi
valid_version "$release_version" || { printf '%s\n' 'Invalid ci-agent release version.' >&2; exit 1; }
filename="ci-agent_${release_version}_${target}.tar.gz"
release_url="$server/cli/releases/$release_version"
download "$release_url/SHA256SUMS" "$work_dir/SHA256SUMS" 1048576
expected=$(awk -v name="$filename" '
  $2 == name { count++; checksum=$1 }
  END {
    if (count != 1 || length(checksum) != 64 || checksum ~ /[^0-9a-f]/) exit 1
    print checksum
  }
' "$work_dir/SHA256SUMS") || { printf '%s\n' 'Invalid release checksum manifest.' >&2; exit 1; }
download "$release_url/$filename" "$work_dir/$filename" 33554432
actual=$(sha256_file "$work_dir/$filename")
if [ "$actual" != "$expected" ]; then
  printf '%s\n' 'Checksum mismatch; the existing binary was not changed.' >&2
  exit 1
fi
members=$(tar -tzf "$work_dir/$filename")
if [ "$members" != 'ci-agent' ]; then
  printf '%s\n' 'Unexpected release archive contents.' >&2
  exit 1
fi
metadata=$(LC_ALL=C tar -tvzf "$work_dir/$filename")
case "$metadata" in
  -*) ;;
  *) printf '%s\n' 'Release archive member must be a regular file.' >&2; exit 1 ;;
esac
case "$metadata" in
  *' link to '*|*' -> '*) printf '%s\n' 'Release archive links are refused.' >&2; exit 1 ;;
esac
tar -xzf "$work_dir/$filename" -C "$work_dir"
if [ ! -f "$work_dir/ci-agent" ] || [ -L "$work_dir/ci-agent" ]; then
  printf '%s\n' 'Release binary is not a regular file.' >&2
  exit 1
fi
chmod 755 "$work_dir/ci-agent"
if [ "$("$work_dir/ci-agent" --version)" != "ci-agent $release_version" ]; then
  printf '%s\n' 'Release binary version does not match the installer.' >&2
  exit 1
fi
mv -f "$work_dir/ci-agent" "$install_dir/ci-agent"
printf '%s\n' "Installed ci-agent $release_version at $install_dir/ci-agent" \
  'Use: ci-agent attach <task-id> --server <server URL>'
case ":$PATH:" in
  *":$install_dir:"*) ;;
  *) printf '%s\n' 'Add the installation directory to PATH, or use the absolute binary path.' ;;
esac
if [ -n "$connection" ]; then
  # curl | sh consumes script input. Open the terminal independently so connect
  # can read actual user input without receiving installer bytes or pipe EOF.
  rm -rf "$work_dir"
  trap - 0 HUP INT TERM
  set -- "$connection" "$task_id" --server "$server"
  # The token reaches the client through its environment, never its argv.
  if [ -n "$session_token" ]; then
    CI_AGENT_SESSION_TOKEN=$session_token
    export CI_AGENT_SESSION_TOKEN
  else
    unset CI_AGENT_SESSION_TOKEN
  fi
  if { [ "$connection" = connect ] || [ -n "$session_token" ]; } && ( : < /dev/tty ) 2>/dev/null; then
    exec "$install_dir/ci-agent" "$@" < /dev/tty
  fi
  exec "$install_dir/ci-agent" "$@" < /dev/null
fi
