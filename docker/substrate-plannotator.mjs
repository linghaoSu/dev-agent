import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

const isAsset = path => typeof path === "string" && /^\/assets\/[A-Za-z0-9_-]+\.(?:js|css|woff2?|ttf|png|webm)$/.test(path);
const MiB = 1024 * 1024;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const uid = (await readFile("/run/ci-agent-trust/actor-uid", "utf8")).trim();
if (!uuid.test(uid)) throw new Error("Missing actor identity");
const local = "http://127.0.0.1:18473";
const endpoint = "/ci-agent/plannotator/";
let binding, child, directory, startup, idle, stopping;
const touch = ms => {
  clearTimeout(idle);
  idle = setTimeout(stop, ms);
};
function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  child?.kill("SIGKILL");
  if (directory) void rm(directory, { recursive: true, force: true }).catch(() => {});
  clearTimeout(idle);
  clearTimeout(lifetime);
  setTimeout(() => process.exit(0), 1200).unref();
}

async function launch(markdown) {
  directory = await mkdtemp("/tmp/plan-");
  const file = directory + "/source.md";
  await writeFile(file, markdown, { flag: "wx", mode: 0o600 });
  if (stopping) throw new Error("Stopped");
  child = spawn("/usr/local/bin/plannotator", ["annotate", file, "--gate", "--json", "--no-jina"], {
    cwd: directory, stdio: "ignore", env: {
      HOME: directory, PATH: "/usr/local/bin:/usr/bin:/bin", PLANNOTATOR_HOME: "/opt/plannotator",
      PLANNOTATOR_AI: "disabled",
      PLANNOTATOR_PORT: "18473", PLANNOTATOR_REMOTE: "0", PLANNOTATOR_SHARE: "disabled", PLANNOTATOR_BROWSER: "none",
    },
  });
  child.once("error", stop);
  child.once("exit", () => {
    // Let the final HTTP response flush before disposing the Actor's private files.
    if (!stopping) touch(2000);
  });
  // Under gVisor the CLI can need over 15s to bind, even with a warm
  // image. Stay below the channel's 40s deadline regardless of retry rate.
  const startupDeadline = AbortSignal.timeout(32_000);
  while (!startupDeadline.aborted && !stopping && child.exitCode === null && child.signalCode === null) {
    try {
      const response = await fetch(local + "/api/plan", { redirect: "error", signal: AbortSignal.any([startupDeadline, AbortSignal.timeout(500)]) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* CLI is binding its loopback socket. */ }
    await wait(100);
  }
  throw new Error("Startup failed");
}

async function bytes(stream, limit) {
  if (!stream) return Buffer.alloc(0);
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) throw new Error("Too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function handle(req, res) {
  const end = status => res.writeHead(status).end();
  if (req.method !== "POST" || !["open", "request", "stop"].some(op => req.url === endpoint + op) ||
      req.headers["content-type"]?.split(";")[0] !== "application/json" ||
      !/^Bearer [A-Za-z0-9_-]{43}$/.test(req.headers.authorization ?? "")) return end(404);
  const capability = Buffer.from(req.headers.authorization);
  if (binding && !timingSafeEqual(binding.capability, capability)) return end(404);
  if (Number(req.headers["content-length"]) > 7 * MiB) return end(413);
  const packet = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bytes(req, 7 * MiB)));
  const { actorUid, artifactId, planHash, markdown, method, path, body } = packet;
  if (actorUid !== uid || typeof artifactId !== "string" || !uuid.test(artifactId) ||
      typeof planHash !== "string" || !/^[0-9a-f]{64}$/.test(planHash)) return end(404);
  const reply = (status, data, type) => {
    res.setHeader("x-ci-agent-actor-uid", uid);
    res.setHeader("x-ci-agent-artifact-id", artifactId);
    res.setHeader("x-ci-agent-plan-hash", planHash);
    if (type) res.setHeader("content-type", type);
    res.writeHead(status).end(data);
  };
  // Router ingress requires client mTLS. Bind exactly once, after the asynchronous body read.
  if (binding && (binding.artifactId !== artifactId || binding.planHash !== planHash ||
      !timingSafeEqual(binding.capability, capability))) return end(404);
  if (req.url === endpoint + "open") {
    if (typeof markdown !== "string" || !markdown || Buffer.byteLength(markdown) > MiB ||
        createHash("sha256").update(markdown).digest("hex") !== planHash) return end(400);
    if (!binding) {
      binding = { artifactId, planHash, capability };
      startup = launch(markdown);
    }
    try { await startup; }
    catch { res.once("finish", stop); return end(503); }
    touch(300_000);
    return reply(204);
  }
  if (!binding) return end(404);
  if (req.url === endpoint + "stop") {
    res.once("finish", stop);
    return reply(204);
  }
  const write = method === "POST";
  if (write) {
    if (!["/api/approve", "/api/feedback"].includes(path) ||
        typeof body !== "string" || Buffer.byteLength(body) > MiB) return end(400);
    const action = JSON.parse(body);
    if (!action || typeof action !== "object" || Array.isArray(action)) return end(400);
  } else if (!["GET", "HEAD"].includes(method) || (!["/", "/api/plan"].includes(path) && !isAsset(path)) || body !== undefined) {
    return end(400);
  }
  await startup;
  if (stopping || child.exitCode !== null) return end(410);
  touch(300_000);
  const upstream = await fetch(local + path, {
    method: write ? "POST" : "GET", redirect: "error", body,
    headers: write ? { "content-type": "application/json" } : {},
    signal: AbortSignal.timeout(10_000),
  });
  if (!upstream.ok || method === "HEAD") await upstream.body?.cancel();
  if (!upstream.ok) return end(upstream.status);
  const type = upstream.headers.get("content-type");
  if (method === "HEAD") return reply(upstream.status, undefined, type);
  const raw = await bytes(upstream.body, (path === "/" || isAsset(path) ? 32 : 7) * MiB);
  if (path === "/" || isAsset(path)) return reply(upstream.status, raw, type);
  const data = JSON.parse(raw.toString("utf8"));
  if (write) {
    if (data.ok !== true) return end(502);
    return reply(upstream.status, JSON.stringify({ ok: true }), "application/json");
  }
  if (typeof data.plan !== "string" || data.mode !== "annotate" || data.gate !== true ||
      data.renderAs !== "markdown") return end(502);
  return reply(upstream.status, JSON.stringify({
    plan: data.plan, mode: data.mode, gate: true, renderAs: data.renderAs,
    sharingEnabled: false, agentTerminal: { enabled: false },
  }), "application/json");
}

const server = createServer({ requestTimeout: 15_000, headersTimeout: 5000 }, (req, res) => {
  void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
});
server.maxConnections = 8;
const lifetime = setTimeout(stop, 1_800_000);
touch(90_000);
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, stop);
await once(server.listen(80, "0.0.0.0"), "listening");
process.setgroups([]);
process.setgid(65534);
process.setuid(65534);
