import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const discovery = "/internal/substrate/run/input";
const run = "/internal/substrate/runs/receipt-fixture";
const gitCandidate = run + "/git-candidate";
const gitCandidateBodyLimit = Math.ceil(8 * 1024 * 1024 * 4 / 3) + 2048;
const mrWorkspace = run + "/mr-workspace";
const mrWorkspaceLimit = 13 * 1024 * 1024;
const projectTools = run + "/project-tools";
const projectToolsLimit = 48 * 1024 * 1024 + 512;
const toolResult = { exitCode: 0, stdout: "fixture-node\n", stderr: "" };
const browserArtifacts = run + "/browser-artifacts";
const testRequest = run + "/test-request";
const recording = run + "/browser-recording";
const recordingLimit = 8 * 1024 * 1024;
const browserArtifactBodyLimit = 1536 * 1024;
const model = "/internal/substrate/model/v1/responses";
const claude = "/internal/substrate/claude/v1/messages";
const agyAuth = "/internal/substrate/claude/agy/auth";
const gemini = "/internal/substrate/claude/v1beta/models/gemini-fixture";
const geminiStream = gemini + ":streamGenerateContent?alt=sse";
const sessionBoot = "/internal/substrate/session/bootstrap";
const sessionCheckout = "/internal/substrate/session/checkout";
const sessionModel = "/internal/substrate/session/model/v1/responses";
const indexInput = "/internal/substrate/review-index/input";
const indexResult = "/internal/substrate/review-index/review-index-" + "a".repeat(40) + "/result";
const prewarmResult = "/internal/substrate/view-hover/view-prewarm-" + "a".repeat(40) + "/result";
const viewHoverInput = "/internal/substrate/view-hover/input";
const viewHoverResult = "/internal/substrate/view-hover/view-hover-" + "a".repeat(40) + "/result";
const viewHoverBodyLimit = 9 * 1024 * 1024;
const viewDiffInput = "/internal/substrate/view-diff/input";
const viewDiffResult = "/internal/substrate/view-diff/view-diff-" + "a".repeat(40) + "/result";
const viewDiffBodyLimit = 16 * 1024 * 1024;
const authorization = "Bearer synthetic.actor.jwt";
const received = [];
let finishModel;
const upstream = createServer((request, response) => {
  let bodyBytes = 0;
  request.on("data", chunk => { bodyBytes += chunk.length; });
  request.once("end", () => {
    const { url, method, headers } = request;
    received.push({ url, method, authorization: headers.authorization, bodyBytes });
    if (url === agyAuth && headers.authorization === "Bearer stale.actor.jwt") return response.writeHead(403).end();
    if (headers.authorization !== authorization) return response.writeHead(401).end();
    if (url === agyAuth) {
      return response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ agyOAuth: "synthetic" }));
    }
    if (url === projectTools) {
      if (headers["x-dev-agent-manager-signature"] !== "synthetic-signature") return response.writeHead(403).end();
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(toolResult));
    }
    if (url === mrWorkspace || url === testRequest || url === gitCandidate || url === browserArtifacts || url === recording) {
      return response.writeHead(headers["x-dev-agent-manager-signature"] === "synthetic-signature" ? 204 : 403).end();
    }
    if (url === model || url === sessionModel || url === claude || url === geminiStream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      finishModel = () => response.end("data: final\n\n");
    } else response.writeHead(204).end();
  });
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
  // Exercise the real routes with a loopback upstream. Docker DNS is covered by the Web image fixture.
  const config = (await readFile(new URL("../apps/web/nginx.conf", import.meta.url), "utf8"))
    .replace(/upstream dev_agent_server\s*\{[^}]*\}/, `upstream dev_agent_server { server 127.0.0.1:${upstream.address().port}; }`);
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
  ${config.replace("listen 80;", `listen 127.0.0.1:${port};`)}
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
  const checkout = run + "/checkout.pack";
  const sessionPack = sessionCheckout + ".pack";
  for (const path of [checkout, sessionPack, agyAuth]) {
    assert.equal((await call(path)).status, 401);
    assert.equal((await call(path, { method: "POST", headers })).status, 404);
    assert.equal((await call(path, { method: "HEAD", headers })).status, 404);
  }
  assert.equal((await call(agyAuth, { headers: { authorization: "Bearer stale.actor.jwt" } })).status, 403);
  const auth = await call(agyAuth, { headers });
  assert.equal(auth.status, 200);
  assert.equal(auth.headers.get("cache-control"), "no-store");
  assert.deepEqual(await auth.json(), { agyOAuth: "synthetic" });
  assert.deepEqual(received.at(-1), { url: agyAuth, method: "GET", authorization, bodyBytes: 0 });
  for (const [url, method] of [[checkout, "GET"], [discovery, "GET"], [run + "/input", "GET"], [run + "/manager-key", "PUT"], [run + "/result", "PUT"],
    [sessionBoot, "POST"], [sessionCheckout, "GET"], [sessionPack, "GET"], [indexInput, "GET"], [indexResult, "PUT"],
    [claude + "/count_tokens", "POST"], [gemini + ":generateContent", "POST"]]) {
    assert.equal((await call(url, { method, headers })).status, 204);
    assert.deepEqual(received.at(-1), { url, method, authorization, bodyBytes: 0 });
  }
  assert.equal((await call(run + "/result", { method: "PUT", headers, body: "a".repeat(512 * 1024) })).status, 204);
  assert.equal(received.at(-1)?.bodyBytes, 512 * 1024);
  assert.equal((await call(sessionBoot, { method: "POST", headers, body: "a".repeat(4096) })).status, 204);
  assert.equal(received.at(-1)?.bodyBytes, 4096);
  assert.equal((await call(sessionBoot, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await call(indexResult, { method: "PUT", headers, body: "a".repeat(10 * 1024 * 1024) })).status, 204);
  assert.equal(received.at(-1)?.bodyBytes, 10 * 1024 * 1024);
  assert.equal((await call(indexInput)).status, 401);
  const scanInput = "/internal/substrate/scans/input";
  assert.equal((await call(scanInput, { headers })).status, 204);
  assert.equal((await call(scanInput)).status, 401);
  for (const resource of ["index", "result"]) {
    const url = "/internal/substrate/scans/scan-" + "a".repeat(40) + "/" + resource;
    assert.equal((await call(url, { method: "PUT", headers, body: "a".repeat(9 * 1024 * 1024) })).status, 204);
    assert.equal((await call(url, { method: "PUT", headers, body: "a".repeat(9 * 1024 * 1024 + 1) })).status, 413);
    assert.equal((await call(url, { headers })).status, 404);
  }
  assert.equal((await call(prewarmResult, { method: "PUT", headers, body: "a".repeat(4096) })).status, 204);
  assert.deepEqual(received.at(-1), { url: prewarmResult, method: "PUT", authorization, bodyBytes: 4096 });
  assert.equal((await call(prewarmResult, { method: "PUT", headers, body: "a".repeat(4097) })).status, 413);
  assert.equal((await call(viewHoverInput, { headers })).status, 204);
  assert.deepEqual(received.at(-1), { url: viewHoverInput, method: "GET", authorization, bodyBytes: 0 });
  assert.equal((await call(viewHoverResult, { method: "PUT", headers, body: "a".repeat(viewHoverBodyLimit) })).status, 204);
  assert.deepEqual(received.at(-1), { url: viewHoverResult, method: "PUT", authorization, bodyBytes: viewHoverBodyLimit });
  assert.equal((await call(viewHoverInput)).status, 401);
  assert.equal((await call(viewDiffInput, { headers })).status, 204);
  assert.deepEqual(received.at(-1), { url: viewDiffInput, method: "GET", authorization, bodyBytes: 0 });
  assert.equal((await call(viewDiffResult, { method: "PUT", headers, body: "a".repeat(viewDiffBodyLimit) })).status, 204);
  assert.deepEqual(received.at(-1), { url: viewDiffResult, method: "PUT", authorization, bodyBytes: viewDiffBodyLimit });
  assert.equal((await call(viewDiffInput)).status, 401);
  const candidateHeaders = { ...headers, "x-dev-agent-manager-signature": "synthetic-signature" };
  assert.equal((await call(gitCandidate, { method: "PUT", headers: candidateHeaders,
    body: "a".repeat(gitCandidateBodyLimit) })).status, 204);
  assert.deepEqual(received.at(-1), { url: gitCandidate, method: "PUT", authorization, bodyBytes: gitCandidateBodyLimit });
  assert.equal((await call(gitCandidate, { method: "PUT", headers })).status, 403);
  assert.equal((await call(gitCandidate, { method: "PUT" })).status, 401);
  const browserHeaders = { ...headers, "x-dev-agent-manager-signature": "synthetic-signature", "content-type": "application/json" };
  assert.equal((await call(mrWorkspace, { method: "POST", headers: browserHeaders, body: Buffer.alloc(mrWorkspaceLimit) })).status, 204);
  assert.deepEqual(received.at(-1), { url: mrWorkspace, method: "POST", authorization, bodyBytes: mrWorkspaceLimit });
  assert.equal((await call(mrWorkspace, { method: "POST", headers })).status, 403);
  assert.equal((await call(mrWorkspace, { method: "POST" })).status, 401);
  const list = JSON.stringify({ targetSha: "a".repeat(40), nonce: "a84f19ef-329b-4b48-82c8-130aabfdb028", command: { op: "list" } });
  const tools = await call(projectTools, { method: "POST", headers: browserHeaders, body: list });
  assert.equal(tools.status, 200);
  assert.deepEqual(await tools.json(), toolResult);
  assert.deepEqual(received.at(-1), { url: projectTools, method: "POST", authorization, bodyBytes: Buffer.byteLength(list) });
  assert.equal((await call(projectTools, { method: "POST", headers: browserHeaders, body: Buffer.alloc(projectToolsLimit) })).status, 200);
  assert.equal(received.at(-1)?.bodyBytes, projectToolsLimit);
  assert.equal((await call(projectTools, { method: "POST", headers })).status, 403);
  assert.equal((await call(projectTools, { method: "POST" })).status, 401);
  assert.equal((await call(testRequest, { method: "POST", headers: browserHeaders, body: Buffer.alloc(768 * 1024) })).status, 204);
  assert.deepEqual(received.at(-1), { url: testRequest, method: "POST", authorization, bodyBytes: 768 * 1024 });
  assert.equal((await call(testRequest, { method: "POST", headers })).status, 403);
  assert.equal((await call(testRequest, { headers })).status, 404);
  assert.equal((await call(testRequest + "/alias", { method: "POST", headers: browserHeaders })).status, 404);
  assert.equal((await call(browserArtifacts, { method: "PUT", headers: browserHeaders,
    body: JSON.stringify("a".repeat(browserArtifactBodyLimit - 2)) })).status, 204);
  assert.deepEqual(received.at(-1), { url: browserArtifacts, method: "PUT", authorization, bodyBytes: browserArtifactBodyLimit });
  assert.equal((await call(browserArtifacts, { method: "PUT", headers })).status, 403);
  assert.equal((await call(browserArtifacts, { method: "PUT" })).status, 401);
  const media = { ...candidateHeaders, "content-type": "video/webm" };
  assert.equal((await call(recording, { method: "PUT", headers: media, body: Buffer.alloc(recordingLimit) })).status, 204);
  assert.deepEqual(received.at(-1), { url: recording, method: "PUT", authorization, bodyBytes: recordingLimit });
  assert.equal((await call(recording, { method: "PUT", headers })).status, 403);
  assert.equal((await call(recording, { method: "PUT" })).status, 401);
  const calls = received.length;
  assert.equal((await call(projectTools, { method: "POST", headers: browserHeaders, body: Buffer.alloc(projectToolsLimit + 1) })).status, 413);
  assert.equal((await call(projectTools, { headers: browserHeaders })).status, 404);
  assert.equal((await call(projectTools + "/alias", { method: "POST", headers: browserHeaders })).status, 404);
  assert.equal((await call(mrWorkspace, { method: "POST", headers: browserHeaders, body: Buffer.alloc(mrWorkspaceLimit + 1) })).status, 413);
  assert.equal((await call(mrWorkspace, { headers: browserHeaders })).status, 404);
  assert.equal((await call(mrWorkspace + "/alias", { method: "POST", headers: browserHeaders })).status, 404);
  assert.equal((await call(geminiStream, { headers })).status, 404);
  assert.equal((await call(agyAuth + "/other", { headers })).status, 404);
  for (const url of [gemini + ":embedContent", gemini + "/other:generateContent", gemini + ":generateContent/other"]) {
    assert.equal((await call(url, { method: "POST", headers })).status, 404);
  }
  assert.equal((await call(recording, { method: "PUT", headers: media, body: Buffer.alloc(recordingLimit + 1) })).status, 413);
  for (const url of [recording + "/other", recording.replace("receipt-fixture", "r".repeat(129))]) {
    assert.equal((await call(url, { method: "PUT", headers: media })).status, 404);
  }
  assert.equal((await call(gitCandidate, { headers: candidateHeaders })).status, 404);
  assert.equal((await call(gitCandidate, { method: "PUT", headers: candidateHeaders,
    body: "a".repeat(gitCandidateBodyLimit + 1) })).status, 413);
  assert.equal((await call(gitCandidate + "/other", { method: "PUT", headers: candidateHeaders })).status, 404);
  assert.equal((await call(gitCandidate.replace("receipt-fixture", "r".repeat(129)),
    { method: "PUT", headers: candidateHeaders })).status, 404);
  for (const method of ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"]) {
    assert.equal((await call(browserArtifacts, { method, headers: browserHeaders })).status, 404);
    assert.equal((await call(recording, { method, headers: media })).status, 404);
  }
  assert.equal((await call(browserArtifacts, { method: "PUT", headers: browserHeaders,
    body: JSON.stringify("a".repeat(browserArtifactBodyLimit - 1)) })).status, 413);
  for (const url of [browserArtifacts + "/other", run + "/other-artifacts",
    browserArtifacts.replace("receipt-fixture", "r".repeat(129))]) {
    assert.equal((await call(url, { method: "PUT", headers: browserHeaders })).status, 404);
  }
  for (const url of ["/internal/substrate", "/internal/substrate/admin", run + "/secret", model + "/", claude, claude + "/", claude + "/list", sessionBoot + "/other", sessionModel + "/", "/internal/substrate/session",
    "/internal/substrate/session/input", run.replace("receipt-fixture", "r".repeat(129)) + "/input"]) {
    assert.equal((await call(url, { headers })).status, 404);
  }
  assert.equal((await call(run + "/result", { method: "PUT", headers, body: "a".repeat(512 * 1024 + 1) })).status, 413);
  assert.equal((await call(sessionBoot, { method: "POST", headers, body: "a".repeat(4097) })).status, 413);
  assert.equal((await call(indexInput, { method: "POST", headers })).status, 404);
  assert.equal((await call(indexResult, { headers })).status, 404);
  assert.equal((await call(indexResult.replace("a".repeat(40), "b".repeat(41)), { method: "PUT", headers })).status, 404);
  assert.equal((await call(indexResult, { method: "PUT", headers, body: "a".repeat(10 * 1024 * 1024 + 1) })).status, 413);
  assert.equal((await call(viewHoverInput, { method: "POST", headers })).status, 404);
  assert.equal((await call(viewHoverResult, { headers })).status, 404);
  assert.equal((await call(viewHoverResult.replace("a".repeat(40), "g".repeat(40)), { method: "PUT", headers })).status, 404);
  assert.equal((await call(viewHoverResult, { method: "PUT", headers, body: "a".repeat(viewHoverBodyLimit + 1) })).status, 413);
  assert.equal((await call(viewDiffInput, { method: "POST", headers })).status, 404);
  assert.equal((await call(viewDiffResult, { headers })).status, 404);
  assert.equal((await call(viewDiffResult.replace("a".repeat(40), "g".repeat(40)), { method: "PUT", headers })).status, 404);
  assert.equal((await call(viewDiffResult, { method: "PUT", headers, body: "a".repeat(viewDiffBodyLimit + 1) })).status, 413);
  assert.equal(received.length, calls);
  for (const url of [model, sessionModel, claude, geminiStream]) {
    const stream = await call(url, { method: "POST", headers });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    assert.equal(decoder.decode((await reader.read()).value), "data: first\n\n");
    finishModel();
    assert.equal(decoder.decode((await reader.read()).value), "data: final\n\n");
    assert.equal((await reader.read()).done, true);
  }
} finally {
  finishModel?.();
  nginx?.kill();
  await stopped;
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(root, { recursive: true, force: true });
}
