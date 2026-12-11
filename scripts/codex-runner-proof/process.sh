#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]

fixture="$(mktemp -d "$RUNNER_TEMP/codex-runner-proof.XXXXXXXX")"
containers=()
cleanup() {
  for id in "${containers[@]}"; do
    docker logs "$id" >&2 2>/dev/null || true
    docker rm -f "$id" >/dev/null || true
  done
  sudo rm -rf "$fixture"
}
trap cleanup EXIT

docker build -t ci-agent-codex-runner:proof -f docker/substrate-codex-runner.Dockerfile .
docker run --rm --network none --entrypoint codex ci-agent-codex-runner:proof --version | grep -F '0.174.0'
mkdir "$fixture/workspace"
git -C "$fixture/workspace" init -q
git -C "$fixture/workspace" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture --allow-empty
head="$(git -C "$fixture/workspace" rev-parse HEAD)"
sudo chown -R 1000:1000 "$fixture/workspace"
openssl rand -hex 32 | sudo tee "$fixture/token" >/dev/null
sudo chmod 0400 "$fixture/token"
install -m 0755 scripts/codex-runner-proof/fake-codex "$fixture/codex"

http() {
  docker exec -i "$container" node --input-type=module - "$@" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const [, , method, path, expected, targetSha, prompt] = process.argv;
const authorization = `Bearer ${readFileSync("/run/ci-agent-control/token", "utf8").trim()}`;
const res = await fetch(`http://127.0.0.1:8091${path}`, {
  method, headers: { authorization },
  ...(method === "PUT" && { body: JSON.stringify({ targetSha, prompt }) }),
});
if (expected !== "any") assert.equal(res.status, Number(expected));
process.stdout.write(await res.text());
JS
}

wait_ready() {
  for ((i=0; i<25; i++)); do
    if http GET /healthz 204 >/dev/null 2>&1; then return; fi
    sleep 0.2
  done
  echo "Runner did not become ready" >&2
  exit 1
}

start_runner() {
  local name="$1"
  mkdir "$fixture/$name"
  container="$(docker run -d --network none \
    --volume "$fixture/workspace:/workspace:ro" \
    --volume "$fixture/$name:/run/ci-agent-output" \
    --volume "$fixture/token:/run/ci-agent-control/token:ro" \
    --volume "$fixture/codex:/usr/local/bin/codex:ro" \
    ci-agent-codex-runner:proof)"
  containers+=("$container")
  wait_ready
}

wait_receipt() {
  local field="$1" receipt
  for ((i=0; i<60; i++)); do
    receipt="$(http GET /runs/test 200)"
    if jq -e "$field" <<< "$receipt" >/dev/null; then
      docker exec "$container" cat /run/ci-agent-output/result.json | jq -e "$field"
      return
    fi
    sleep 0.2
  done
  printf 'Unexpected Runner receipt: %s\n' "$receipt" >&2
  exit 1
}

wait_child() {
  for ((i=0; i<40; i++)); do
    if child="$(docker exec "$container" cat /run/ci-agent-output/stdout.jsonl | jq -er 'select(.childPid) | .childPid')"; then return; fi
    sleep 0.2
  done
  echo "Synthetic child was not launched" >&2
  exit 1
}

start_runner normal
http PUT /runs/test 422 "$(printf '%040d' 0)" ok >/dev/null
http PUT /runs/test 202 "$head" ok >/dev/null
wait_receipt ".state == \"exited\" and .exitCode == 0 and .targetSha == \"$head\" and (has(\"signal\") | not)"
docker exec "$container" grep -F 'synthetic.result' /run/ci-agent-output/stdout.jsonl
docker exec "$container" grep -F 'synthetic stderr' /run/ci-agent-output/stderr.log
docker exec "$container" grep -F 'synthetic answer' /run/ci-agent-output/answer/final.txt
http PUT /runs/test 200 "$head" ok >/dev/null
http PUT /runs/test 409 "$head" signal >/dev/null

start_runner failure
http PUT /runs/test 202 "$head" failure >/dev/null
wait_receipt '.state == "exited" and .exitCode == 7 and (has("signal") | not)'

start_runner signaled
http PUT /runs/test 202 "$head" signal >/dev/null
wait_receipt '.state == "exited" and .signal == "terminated" and (has("exitCode") | not)'

start_runner cancel
http PUT /runs/test 202 "$head" block >/dev/null
wait_child
http DELETE /runs/test 202 >/dev/null
wait_receipt '.state == "cancelled" and has("signal")'
for ((i=0; i<40; i++)); do
  if ! docker exec "$container" kill -0 "$child" >/dev/null 2>&1; then break; fi
  sleep 0.2
done
if docker exec "$container" kill -0 "$child" >/dev/null 2>&1; then
  echo "Synthetic process group was not reaped" >&2
  exit 1
fi

start_runner restart
http PUT /runs/test 202 "$head" block >/dev/null
wait_child
docker kill --signal KILL "$container" >/dev/null
docker start "$container" >/dev/null
wait_ready
wait_receipt '.state == "failed" and .error == "runner_restarted"'
http PUT /runs/test 200 "$head" block | jq -e '.state == "failed" and .error == "runner_restarted"'
[[ "$(docker exec "$container" grep -c 'synthetic.result' /run/ci-agent-output/stdout.jsonl)" == 1 ]]
