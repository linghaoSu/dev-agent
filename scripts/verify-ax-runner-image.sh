#!/bin/sh
set -eu

AX_RUNNER_BUILD_IMAGE=${1:?Specify the built AX runner image}
smoke_id=${2:?Specify a unique CI job identity}


docker run --rm --entrypoint sh "$AX_RUNNER_BUILD_IMAGE" -lc 'node --version && command -v ax-task-runner && test -s /opt/ci-agent/ax-execute.mjs && test -s /opt/ci-agent/ax-workspace.mjs && ps -p "$$" -o stat= -o lstart= > /dev/null && codex --version'

docker run --rm --entrypoint node "$AX_RUNNER_BUILD_IMAGE" --input-type=module -e 'import { snapshotAxSessionHistory } from "/opt/ci-agent/ax-session-history.mjs"; if (typeof snapshotAxSessionHistory !== "function") process.exit(1); console.log("AX Session history module loaded");'
# Read back the content pins manifest from the final image and re-hash every
# pinned file; the Guest-based attestation test only runs with a live Guest.
app_server_digest=$(sha256sum docker/ax-codex-session-server.mjs)
executor_relay_digest=$(sha256sum docker/ax-codex-session-relay.mjs)
docker run --rm --entrypoint node "$AX_RUNNER_BUILD_IMAGE" -e '
  const fs = require("node:fs"), { createHash } = require("node:crypto");
  const manifest = JSON.parse(fs.readFileSync("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
  if (manifest.version !== 1 || manifest.backend !== "ax") throw Error("unexpected pins manifest");
  const helperNames = { bridgeModuleHash: "codex-controlled-bridge.mjs", censusModuleHash: "codex-controlled-quiescence.mjs",
    environmentModuleHash: "codex-controlled-environment.mjs", executeModuleHash: "ax-execute.mjs" };
  const files = [
    ...Object.values(manifest.executables),
    ...Object.entries(helperNames).map(([key, name]) => ({ path: "/opt/ci-agent/" + name, sha256: manifest.helpers[key] })),
    { path: "/opt/ci-agent/ax-workspace.mjs", sha256: manifest.gitProof.workspaceModuleHash },
    { path: "/usr/bin/git", sha256: manifest.gitProof.gitExecutableHash },
  ];
  const paired = [
    ["ax-codex-session-server.mjs", manifest.sessionAppServer, process.argv[1]],
    ["ax-codex-session-relay.mjs", manifest.sessionExecutorRelay, process.argv[2]],
  ];
  for (const [name, pin, source] of paired) {
    if (pin !== source) throw Error("source pin mismatch: " + name);
    files.push({ path: "/opt/ci-agent/" + name, sha256: pin });
  }
  for (const file of files) {
    const digest = createHash("sha256").update(fs.readFileSync(fs.realpathSync(file.path))).digest("hex");
    if (digest !== file.sha256) throw Error("pin mismatch: " + file.path);
  }
  console.log("AX image pins verified: " + files.length + " files");
' "${app_server_digest%% *}" "${executor_relay_digest%% *}"
# Mandatory source-build proof against this exact local image, before push.
# Dependencies and test scripts exist only in the unpushed derivative.
# Capture each status explicitly: under errexit a bare failing step would
# exit before the diagnostic line below is printed.
if ax_native_built_id="$(docker image inspect "$AX_RUNNER_BUILD_IMAGE" --format '{{.Id}}')"; then ax_native_before_exit=0; else ax_native_before_exit=$?; fi
ax_native_smoke_image="${AX_RUNNER_BUILD_IMAGE}-native-smoke"
docker run --rm --entrypoint sh "$AX_RUNNER_BUILD_IMAGE" -c 'test ! -e /opt/ci-agent/native-build-smoke'
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 \
  --build-arg AX_NATIVE_SMOKE_IMAGE="$AX_RUNNER_BUILD_IMAGE" \
  -f scripts/ax-native-build-smoke/Dockerfile -t "$ax_native_smoke_image" .
if ax_native_after_id="$(docker image inspect "$AX_RUNNER_BUILD_IMAGE" --format '{{.Id}}')"; then ax_native_after_exit=0; else ax_native_after_exit=$?; fi
if test -n "$ax_native_built_id" && test "$ax_native_after_id" = "$ax_native_built_id"; then ax_native_comparison_exit=0; else ax_native_comparison_exit=$?; fi
printf 'AX_NATIVE_IMAGE_IDENTITY before=%s after=%s inspectBeforeExit=%s inspectAfterExit=%s comparisonExit=%s\n' \
  "$ax_native_built_id" "$ax_native_after_id" "$ax_native_before_exit" "$ax_native_after_exit" "$ax_native_comparison_exit"
test "$ax_native_before_exit" -eq 0 && test "$ax_native_after_exit" -eq 0 && test "$ax_native_comparison_exit" -eq 0
if docker run --rm --pull never --platform linux/amd64 --user 0:0 \
  --cap-drop ALL --cap-add AUDIT_WRITE --cap-add KILL --cap-add NET_BIND_SERVICE \
  --network none -e HOME=/workspace/ax-native-smoke/private \
  -e AX_NATIVE_SMOKE_BASE_IMAGE_ID="$ax_native_built_id" "$ax_native_smoke_image" \
  > ax-native-build-smoke.actual.json 2> ax-native-build-smoke.diagnostics.log; then
  cat ax-native-build-smoke.actual.json
else
  cat ax-native-build-smoke.diagnostics.log >&2
  exit 1
fi
# Same production helper bytes, synthetic PTY only; original native gate
# above always completes startup and both real source rebuild cases.
ax_pty_name="ci-agent-pty-smoke-${smoke_id}"
ax_pty_cidfile="ax-session-pty-smoke-${smoke_id}.cid"
cleanup_ax_pty_smoke() {
  if [ -s "$ax_pty_cidfile" ]; then
    ax_pty_cid="$(cat "$ax_pty_cidfile")"
    case "$ax_pty_cid" in ''|*[!a-f0-9]*) return 1 ;; esac
    test "${#ax_pty_cid}" -eq 64 || return 1
    ax_pty_remaining="$(docker container ls -a --no-trunc --filter "id=$ax_pty_cid" --format '{{.ID}}')" || return 1
    if [ -n "$ax_pty_remaining" ]; then
      test "$ax_pty_remaining" = "$ax_pty_cid" || return 1
      ax_pty_label="$(docker container inspect "$ax_pty_cid" --format '{{index .Config.Labels "ci-agent.validation.session-pty"}}')" || return 1
      test "$ax_pty_label" = "$ax_pty_name" || return 1
      docker container rm --force "$ax_pty_cid" >/dev/null || return 1
    fi
    ax_pty_remaining="$(docker container ls -a --no-trunc --filter "id=$ax_pty_cid" --format '{{.ID}}')" || return 1
    test -z "$ax_pty_remaining" || return 1
  fi
}
trap cleanup_ax_pty_smoke EXIT
test ! -e "$ax_pty_cidfile"
if docker run --rm --pull never --platform linux/amd64 --name "$ax_pty_name" --cidfile "$ax_pty_cidfile" \
  --label "ci-agent.validation.session-pty=$ax_pty_name" --user 0:0 --cap-drop ALL --read-only --network none \
  --tmpfs /tmp:rw,nosuid,nodev,mode=700 --tmpfs /workspace:rw,nosuid,nodev,mode=700 \
  --tmpfs /pnpm/global/5/pty-fixture:rw,nosuid,exec,size=300m,mode=700 \
  -e AX_NATIVE_SMOKE_BASE_IMAGE_ID="$ax_native_built_id" --entrypoint node "$ax_native_smoke_image" \
  /opt/ci-agent/native-build-smoke/pty.mjs > ax-session-pty-smoke.actual.json 2> ax-session-pty-smoke.diagnostics.log; then
  cat ax-session-pty-smoke.actual.json
else
  cat ax-session-pty-smoke.actual.json
  cat ax-session-pty-smoke.diagnostics.log >&2
  exit 1
fi
test -s "$ax_pty_cidfile"
cleanup_ax_pty_smoke
trap - EXIT
