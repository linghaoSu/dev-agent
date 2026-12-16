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
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=api.example.test \
  -addext 'subjectAltName=DNS:api.example.test,DNS:other.example.test' -keyout "$root/key.pem" -out "$root/cert.pem"
chmod 644 "$root/key.pem"
echo -n aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa > "$root/owner/producer"
# As in helpers/issue-preview/sidecar.mjs, only hosted Docker lacks the
# Chromium sandbox. Exercise the real owner with network disabled.
cat > "$root/fixture.mjs" <<'JS'
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync, appendFileSync } from "node:fs";
import { once } from "node:events";
import { loadPackagedPlaywrightChromium } from "./playwright-browser-session.mjs";
const chromium = await loadPackagedPlaywrightChromium();
const launch = chromium.launch.bind(chromium);
chromium.launch = options => {
  assert.equal(options.chromiumSandbox, true);
  return launch({ ...options, chromiumSandbox: false });
};
function api(req, res) {
  appendFileSync("/tmp/api-log", req.method + " " + req.headers.host + req.url + "\n");
  if (req.url !== "/no-cors") res.setHeader("access-control-allow-origin", "http://127.0.0.1:4173");
  if (req.url === "/redirect") return res.writeHead(302, { location: "https://api.example.test:8443/leak" }).end();
  if (req.method === "OPTIONS") {
    if (req.url === "/forbidden" || req.headers.authorization) return res.writeHead(403).end();
    return res.writeHead(204, { "access-control-allow-headers": "authorization", "access-control-allow-methods": "GET" }).end();
  }
  res.end("verified");
}
for (const port of [8443, 8444, 8080]) {
  const endpoint = port === 8080 ? createServer(api)
    : createHttpsServer({ key: readFileSync("/tmp/key.pem"), cert: readFileSync("/tmp/cert.pem") }, api);
  await once(endpoint.listen(port, "127.0.0.1"), "listening");
}
for (const port of [18440, 18441, 18442, 18443]) {
  const manager = createServer((req, res) => {
    appendFileSync("/tmp/slots", port + " " + req.method + " " + req.url + "\n");
    if (req.headers.origin !== "http://127.0.0.1:4173" || req.headers.cookie || req.headers.referer ||
        req.headers["sec-fetch-site"] || req.headers["sec-fetch-dest"]) return res.writeHead(403).end();
    if (req.url !== "/deny") res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    if (req.url === "/jump") return res.writeHead(302, { location: "/escaped" }).end();
    if (req.method === "OPTIONS") {
      if (req.headers.authorization || req.headers["access-control-request-headers"] !== "authorization" ||
          req.headers["access-control-request-method"] !== "GET" || req.url === "/not-allowed") return res.writeHead(403).end();
      return res.writeHead(204, { "Access-Control-Allow-Headers": "authorization" }).end();
    }
    if (req.url === "/private" && req.headers.authorization !== "Bearer synthetic") return res.writeHead(403).end();
    res.setHeader("X-Untrusted", "invalid");
    res.setHeader("Access-Control-Expose-Headers", "X-Untrusted, ETag");
    res.setHeader("ETag", "fixture");
    res.end("slot" + port);
  });
  await once(manager.listen(port, "127.0.0.1"), "listening");
}
const server = createServer((req, res) => {
  if (req.url === "/slot") return res.writeHead(302, { location: "http://127.0.0.1:18440/admin" }).end();
  if (req.url === "/bounce") return res.writeHead(302, { location: "http://www.team.test:8080/leak" }).end();
  res.writeHead(200, { "content-type": "text/html" }).end(`<h1>Loopback fixture</h1>
<script>
(async () => {
  const calls = [];
  const api = "https://api.example.test:8443";
  const auth = { headers: { authorization: "fixture" } };
  const probe = (url, options) => fetch(url, options).then(r => r.text()).catch(() => "blocked");
  for (const path of ["/apis", "/redirect", "/no-cors", "/forbidden", "/auth"]) {
    calls.push(await probe(api + path, path === "/auth" || path === "/forbidden" ? auth : undefined));
  }
  for (const url of ["https://api.example.test:8444/docs", "https://other.example.test:8443/docs",
      "http://www.team.test:8080/docs", "http://deep.www.team.test:8080/docs", "http://team.test:8080/docs"]) {
    calls.push(await probe(url));
  }
  const httpIP = "http://192.0.2.18:8080";
  const httpsIP = "https://192.0.2.18";
  const credential = { headers: { authorization: "Bearer synthetic" } };
  calls.push(await fetch(httpIP + "/check?q=1").then(async r => {
    if (r.url !== httpIP + "/check?q=1" || r.headers.has("x-untrusted") || r.headers.get("etag") !== "fixture")
      return "bad-response";
    return r.text();
  }).catch(() => "blocked"));
  calls.push(await new Promise(resolve => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", httpsIP + "/xhr");
    xhr.onload = () => resolve(xhr.responseText);
    xhr.onerror = () => resolve("blocked");
    xhr.send();
  }));
  calls.push(await probe(httpsIP + "/private", credential));
  calls.push(await probe(httpsIP + "/not-allowed", credential));
  for (const url of [httpIP + "/deny", httpIP + "/jump", httpIP + "//wrong", "http://192.0.2.18:8081/no",
      "https://192.0.2.19/no", "http://127.0.0.1:18440/admin"]) calls.push(await probe(url));
  calls.push(await probe(httpIP + "/forged", { headers: { "x-ci-agent-jwt": "not-allowed" } }));
  if (calls.includes("verified")) {
    calls.push(await probe("/slot"));
    calls.push(await probe("/bounce"));
    for (const tag of ["img", "iframe"]) {
      await new Promise(resolve => {
        const node = document.createElement(tag);
        node.onload = node.onerror = resolve;
        node.src = "/bounce";
        document.body.appendChild(node);
      });
    }
  }
  document.querySelector("h1").textContent = calls.join(",");
})();
</script>`);
});
await once(server.listen(4173, "127.0.0.1"), "listening");
await import("./real-owner.mjs");
server.close();
JS
previous=
for actor in aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb cccccccc-cccc-cccc-cccc-cccccccccccc; do
  echo "$actor" > "$root/actor-uid"
  origins=()
  if [[ "$actor" != c* ]]; then origins=("http://*.team.test:*" "http://192.0.2.18:8080" "https://192.0.2.18" "https://api.example.test:8443"); fi
  id=$(docker run --network none --pull never -d \
    --add-host api.example.test:127.0.0.1 --add-host other.example.test:127.0.0.1 \
    --add-host www.team.test:127.0.0.1 --add-host deep.www.team.test:127.0.0.1 --add-host team.test:127.0.0.1 \
    -v "$root/key.pem:/tmp/key.pem:ro" -v "$root/cert.pem:/tmp/cert.pem:ro" -e NODE_EXTRA_CA_CERTS=/tmp/cert.pem \
    -v "$root/actor-uid:/run/ci-agent-store-identity/actor-uid:ro" \
    -v "$root/owner:/run/ci-agent-store-owner:ro" \
    -v "$root/fixture.mjs:/opt/ci-agent/substrate-playwright-owner.mjs:ro" \
    -v "$PWD/docker/substrate-playwright-owner.mjs:/opt/ci-agent/real-owner.mjs:ro" \
    -e CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN=http://127.0.0.1:4173 \
    --entrypoint /bin/bash "$image" -ec 'mkdir -p /run/ci-agent-browser-{command,artifacts,finalize}; exec /bin/bash /opt/ci-agent/substrate-playwright-start.sh review-store "$@"' fixture "${origins[@]}")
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
    expected=blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked
    if [[ "$actor" == b* ]]; then expected=verified,blocked,blocked,blocked,verified,blocked,blocked,verified,blocked,blocked; fi
    if [[ "$actor" == b* ]]; then
      expected+=,slot18441,slot18442,slot18442,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked
    else
      expected+=,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked,blocked
    fi
    for i in {1..30}; do
      result=$(docker exec --user 1000:1000 -e CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE="$ready" "$id" ci-agent-playwright text h1)
      if [[ "$result" == "$expected" ]]; then break; fi
      if (( i == 30 )); then echo "Unexpected API result: $result"; exit 1; fi
      sleep .2
    done
    if [[ "$actor" == b* ]]; then
      test "$(docker exec "$id" cat /tmp/slots)" = '18441 GET /check?q=1
18442 GET /xhr
18442 OPTIONS /private
18442 GET /private
18442 OPTIONS /not-allowed
18441 GET /deny
18441 GET /jump'
      test "$(docker exec "$id" cat /tmp/api-log)" = 'GET api.example.test:8443/apis
GET api.example.test:8443/redirect
GET api.example.test:8443/no-cors
OPTIONS api.example.test:8443/forbidden
OPTIONS api.example.test:8443/auth
GET api.example.test:8443/auth
GET www.team.test:8080/docs'
    else
      docker exec "$id" test ! -e /tmp/api-log
      docker exec "$id" test ! -e /tmp/slots
    fi
  fi
  docker rm -f "$id" >/dev/null
  id=
done
