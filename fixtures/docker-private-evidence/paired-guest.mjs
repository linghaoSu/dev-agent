// Keep the Actor offline. The fixture carries its original signed bytes over the mTLS router.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTLS } from "node:https";
import { json, text } from "node:stream/consumers";

const uid = readFileSync("/run/identity/uid", "utf8").trim();
const key = "/tmp/key.pem", cert = "/tmp/cert.pem";
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fixture",
  "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
const queue = [];
const relay = createTLS({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
  assert.equal(req.headers.authorization, "Bearer substrate-egress-placeholder");
  const payload = await text(req);
  queue.push({ request: { url: req.url, method: req.method, payload,
    control: req.headers["x-ci-agent-private-control"], signature: req.headers["x-ci-agent-signature"] }, res });
});
await once(relay.listen(8443, "127.0.0.1"), "listening");
let exit;
const child = spawn("/opt/ci-agent/private-question/entrypoint.mjs", [], {
  env: { PATH: process.env.PATH, CI_AGENT_REVIEW_ORIGIN: "https://127.0.0.1:8443", NODE_EXTRA_CA_CERTS: cert },
  stdio: "ignore",
});
child.on("exit", code => { exit = code; });
createServer(async (req, res) => {
  if (req.url !== "/turn") return res.writeHead(404).end();
  if (req.method === "POST") {
    const response = await json(req);
    const pending = queue.shift();
    pending.res.writeHead(response.status, { "content-type": response.media ?? "application/json" }).end(response.body);
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ uid, exit, request: queue[0]?.request }));
}).listen(80, "0.0.0.0");
