#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]]
receipt="$RUNNER_TEMP/selenium-live-preview"
mkdir -p "$receipt"
export DISPLAY=:99
Xvfb "$DISPLAY" -screen 0 800x600x24 -nolisten tcp >"$receipt/xvfb.log" 2>&1 &
display_pid=$!
vnc_pid=
web_pid=
cleanup() {
  for pid in "$web_pid" "$vnc_pid" "$display_pid"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      if kill -0 "$pid" 2>/dev/null; then return 1; fi
    fi
  done
}
trap cleanup EXIT
for ((attempt=0;attempt<50;attempt++)); do
  if xdpyinfo >/dev/null 2>&1; then break; fi
  sleep 0.1
done
xdpyinfo >/dev/null
x11vnc -display "$DISPLAY" -localhost -viewonly -nopw -forever -shared -rfbport 5900 >"$receipt/vnc.log" 2>&1 &
vnc_pid=$!
websockify --web /usr/share/novnc 127.0.0.1:7900 127.0.0.1:5900 >"$receipt/websockify.log" 2>&1 &
web_pid=$!
preview_ready() {
  curl -fsS --max-time 1 http://127.0.0.1:7900/vnc.html >/dev/null &&
    timeout 2 bash -c 'IFS= read -r banner < /dev/tcp/127.0.0.1/5900 && [[ "$banner" == "RFB 003.008" ]]' 2>/dev/null
}
for ((attempt=0;attempt<50;attempt++)); do
  if preview_ready; then break; fi
  sleep 0.1
done
preview_ready
SELENIUM_TEST_LIVE_DISPLAY=1 pnpm exec vitest run tests/selenium-preview-nginx.integration.test.ts \
  --no-file-parallelism -t 'lets a non-initiator' | tee "$receipt/test.log"
