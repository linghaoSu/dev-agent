import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const discovery = "/internal/substrate/run/input";
const run = "/internal/substrate/runs/receipt-fixture";
const model = "/internal/substrate/model/v1/responses";
const scan = "/internal/substrate/scans/scan-fixture";
const view = "/internal/substrate/view-diff/view-fixture";
const gitCandidate = run + "/git-candidate";
const callbackLimits = new Map([
  [scan + "/index", 9 * 1024 * 1024],
  [scan + "/result", 9 * 1024 * 1024],
  [view + "/result", 16 * 1024 * 1024],
  [gitCandidate, Math.ceil(8 * 1024 * 1024 * 4 / 3) + 2048],
]);
const signature = "synthetic-manager-signature";
const authorization = "Bearer synthetic.actor.jwt";
const received = [];
let finishModel;
const upstream = createServer(async (request, response) => {
  const { url, method, headers } = request;
  const digest = createHash("sha256");
  for await (const chunk of request) digest.update(chunk);
  received.push({ url, method, authorization: headers.authorization,
    ...(url === gitCandidate ? { signature: headers["x-dev-agent-manager-signature"], digest: digest.digest("hex") } : {}),
  });
  if (headers.authorization !== authorization) return response.writeHead(401).end();
  if (url === gitCandidate && headers["x-dev-agent-manager-signature"] !== signature) return response.writeHead(403).end();
  if (url === model) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: first\n\n");
    finishModel = () => response.end("data: final\n\n");
  } else response.writeHead(204).end();
});
const root = await mkdtemp(path.join(tmpdir(), "substrate-nginx-"));
const probe = createServer();
let nginx;
let stopped;
try {
  upstream.listen(0, "127.0.0.1");
  probe.listen(0, "127.0.0.1");
  await Promise.all([once(upstream, "listening"), once(probe, "listening")]);
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const config = await readFile(new URL("../apps/web/nginx.conf", import.meta.url), "utf8");
  await writeFile(path.join(root, "nginx.conf"), `error_log stderr;
pid nginx.pid;
master_process off;
events {}
http {
  access_log off;
  client_body_temp_path client_body;
  proxy_temp_path proxy_body;
  fastcgi_temp_path fastcgi_body;
  uwsgi_temp_path uwsgi_body;
  scgi_temp_path scgi_body;
  ${config.replace("listen 80;", `listen 127.0.0.1:${port};`)
    .replaceAll("http://server:8787", `http://127.0.0.1:${upstream.address().port}`)}
}
`);
  nginx = spawn("nginx", ["-p", root + "/", "-c", "nginx.conf", "-g", "daemon off;"], { stdio: "inherit" });
  stopped = once(nginx, "close");
  const call = (url, init) => fetch(`http://127.0.0.1:${port}${url}`, { signal: AbortSignal.timeout(5000), ...init });
  let denied;
  for (let attempt = 0; attempt < 30 && nginx.exitCode === null; attempt++) {
    denied = await call(discovery, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    if (denied) break;
    await delay(100);
  }
  assert.equal(denied?.status, 401);
  const headers = { authorization };
  for (const [url, method] of [[discovery, "GET"], [run + "/input", "GET"], [run + "/manager-key", "PUT"], [run + "/result", "PUT"]]) {
    assert.equal((await call(url, { method, headers })).status, 204);
    assert.deepEqual(received.at(-1), { url, method, authorization });
  }
  assert.equal((await call(run + "/result", { method: "PUT", headers, body: "a".repeat(512 * 1024) })).status, 204);
  const scanInput = "/internal/substrate/scans/input", viewInput = "/internal/substrate/view-diff/input";
  for (const url of [scanInput, viewInput]) {
    assert.equal((await call(url)).status, 401);
    assert.equal((await call(url, { headers })).status, 204);
    assert.deepEqual(received.at(-1), { url, method: "GET", authorization });
  }
  for (const [url, cap] of callbackLimits) {
    const body = "x".repeat(cap);
    const writeHeaders = url === gitCandidate ? { ...headers, "X-Dev-Agent-Manager-Signature": signature } : headers;
    assert.equal((await call(url, { method: "PUT", headers: writeHeaders, body })).status, 204);
    assert.deepEqual(received.at(-1), { url, method: "PUT", authorization,
      ...(url === gitCandidate ? { signature, digest: createHash("sha256").update(body).digest("hex") } : {}),
    });
  }
  assert.equal((await call(gitCandidate, { method: "PUT", headers })).status, 403);
  const calls = received.length;
  for (const url of [
    "/internal/substrate", "/internal/substrate/admin", run + "/secret", gitCandidate + "/", model + "/",
    scan + "/secret", view + "/index", run.replace("receipt-fixture", "r".repeat(129)) + "/input",
    scan.replace("scan-fixture", "x".repeat(129)) + "/result", view.replace("view-fixture", "x".repeat(129)) + "/result",
  ]) {
    assert.equal((await call(url, { headers })).status, 404);
  }
  assert.equal((await call(run + "/result", { method: "PUT", headers, body: "a".repeat(512 * 1024 + 1) })).status, 413);
  for (const url of [scanInput, viewInput]) assert.equal((await call(url, { method: "PUT", headers })).status, 405);
  for (const [url, cap] of callbackLimits) {
    assert.equal((await call(url, { method: "GET", headers })).status, 405);
    assert.equal((await call(url, { method: "PUT", headers, body: "x".repeat(cap + 1) })).status, 413);
  }
  assert.equal(received.length, calls);
  const stream = await call(model, { method: "POST", headers });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), "data: first\n\n");
  finishModel();
  assert.equal(decoder.decode((await reader.read()).value), "data: final\n\n");
  assert.equal((await reader.read()).done, true);
} finally {
  finishModel?.();
  nginx?.kill();
  await stopped;
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(root, { recursive: true, force: true });
}
