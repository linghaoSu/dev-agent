#!/bin/bash
# CI exercises three isolated Actor roots with the same producer snapshot.
set -euo pipefail
root=$(mktemp -d)
image=dev-agent-playwright:protected-preview
id=
cleanup() {
  if [[ -n "$id" ]]; then docker rm -f "$id" >/dev/null || true; fi
  rm -rf "$root"
}
trap cleanup EXIT
mkdir "$root/owner"
echo -n aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa > "$root/owner/producer"
# As in helpers/issue-preview/sidecar.mjs, only hosted Docker lacks the
# Chromium sandbox. Exercise the real owner with network disabled.
cat > "$root/fixture.mjs" <<'JS'
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { loadPackagedPlaywrightChromium } from "./playwright-browser-session.mjs";
const chromium = await loadPackagedPlaywrightChromium();
const launch = chromium.launch.bind(chromium);
chromium.launch = options => {
  assert.equal(options.chromiumSandbox, true);
  return launch({ ...options, chromiumSandbox: false });
};
const server = createServer((req, res) => res.end("<h1>Loopback fixture</h1>"));
await once(server.listen(4173, "127.0.0.1"), "listening");
await import("./real-owner.mjs");
server.close();
JS
previous=
for actor in aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb cccccccc-cccc-cccc-cccc-cccccccccccc; do
  echo "$actor" > "$root/actor-uid"
  id=$(docker run --network none --pull never -d \
    -v "$root/actor-uid:/run/ci-agent-store-identity/actor-uid:ro" \
    -v "$root/owner:/run/ci-agent-store-owner:ro" \
    -v "$root/fixture.mjs:/opt/ci-agent/substrate-playwright-owner.mjs:ro" \
    -v "$PWD/docker/substrate-playwright-owner.mjs:/opt/ci-agent/real-owner.mjs:ro" \
    -e CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN=http://127.0.0.1:4173 \
    --entrypoint /bin/bash "$image" -ec 'mkdir -p /run/ci-agent-browser-{command,artifacts,finalize}; exec /bin/bash /opt/ci-agent/substrate-playwright-start.sh review-store')
  ready=/run/ci-agent-browser-command/ready.json
  if [[ "$actor" == a* ]]; then
    for i in {1..60}; do
      if docker logs "$id" 2>&1 | grep -q 'Browser withheld from store producer'; then break; fi
      if (( i == 60 )); then exit 1; fi
      sleep .2
    done
    docker exec "$id" bash -ec 'test -z "$(find /run/ci-agent-browser-* -mindepth 1 -print -quit)"'
  else
    docker exec "$id" bash -ec 'for i in {1..180}; do if test -s /run/ci-agent-browser-command/ready.json; then exit 0; fi; sleep .2; done; exit 1'
    fingerprint=$(docker exec "$id" node -e '
      const { CI_AGENT_PLAYWRIGHT_TOKEN: token } = JSON.parse(require("node:fs").readFileSync(process.argv[1]));
      if (!token) process.exit(1);
      process.stdout.write(require("node:crypto").createHash("sha256").update(token).digest("hex"));
    ' "$ready")
    test "$previous" != "$fingerprint"
    previous=$fingerprint
    docker exec --user 1000:1000 -e CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE="$ready" "$id" \
      ci-agent-playwright open http://127.0.0.1:4173 >/dev/null
  fi
  docker rm -f "$id" >/dev/null
  id=
done
