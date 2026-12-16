import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { request } from "./actor-io.mjs";
import { signManagerBody } from "./manager-result.mjs";

const preview = "http://127.0.0.1:4173";
const requestFields = new Set(["accept", "accept-language", "content-type", "authorization", "origin",
  "access-control-request-method", "access-control-request-headers", "if-match", "if-none-match", "x-requested-with"]);
const responseFields = new Set(["content-type", "content-language", "etag", "access-control-allow-origin",
  "access-control-allow-credentials", "access-control-allow-methods", "access-control-allow-headers",
  "access-control-expose-headers", "access-control-max-age"]);

function mappings(origins) {
  if (!Array.isArray(origins) || !origins.length || origins.length > 8 ||
      origins.some((value, i) => typeof value !== "string" || value.length > 268 || (i && value <= origins[i - 1]))) {
    throw new Error("Invalid test destination policy");
  }
  return origins.flatMap((origin, index) => {
    const url = new URL(origin.replace(/:\*$/, ""));
    if (!isIPv4(url.hostname)) return [];
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) throw new Error("Invalid IP destination");
    return [{ origin, index, port: 18440 + index }];
  });
}

function valid(req, port) {
  const h = req.headers;
  if (h.host !== "127.0.0.1:" + port || !["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"].includes(req.method) ||
      req.url.length > 4096 || !req.url.startsWith("/") || /^\/\//.test(req.url) || /[\\#\s]/.test(req.url) ||
      h.upgrade || h["proxy-authorization"] || h["content-encoding"] || (h.origin && h.origin !== preview) ||
      (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin") ||
      (h.referer && URL.parse(h.referer)?.origin !== preview)) return false;
  const url = URL.parse(req.url, preview);
  return url?.origin === preview && url.pathname + url.search === req.url;
}

async function payload(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512 * 1024) throw new Error("Body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("base64");
}

// The client never supplies a destination, a signing context or an upstream
// URL. Every request must pass a fresh server-side lease and policy check.
export async function startTestApis(origins, runPath, input, key, execution) {
  if (input.outputKind !== undefined || input.workspaceKind !== undefined || input.browserArtifactsVersion !== 1) {
    throw new Error("Test APIs require a browser review");
  }
  const endpoints = mappings(origins);
  if (!endpoints.length) throw new Error("No IP test destinations");
  const policyDigest = createHash("sha256").update(JSON.stringify(origins)).digest("hex");
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([execution, shutdown.signal]);
  const servers = [];
  let active = 0;
  const close = () => {
    shutdown.abort();
    for (const server of servers.splice(0)) {
      server.close();
      server.closeAllConnections();
    }
  };
  lifetime.addEventListener("abort", close, { once: true });
  try {
    for (const { port, index } of endpoints) {
      lifetime.throwIfAborted();
      const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 20_000, headersTimeout: 5000 }, async (req, res) => {
        if (!valid(req, port)) return res.writeHead(403).end();
        if (active >= 4) return res.writeHead(429).end();
        active++;
        const disconnected = new AbortController();
        const signal = AbortSignal.any([lifetime, disconnected.signal, AbortSignal.timeout(20_000)]);
        res.once("close", () => disconnected.abort());
        signal.addEventListener("abort", () => res.destroy(), { once: true });
        try {
          const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => requestFields.has(name)));
          const body = JSON.stringify({ policyDigest, index, method: req.method, path: req.url,
            headers, body: await payload(req), nonce: randomUUID() });
          signal.throwIfAborted();
          const reply = await request(runPath + "/test-request", { method: "POST", body,
            signature: signManagerBody(key, input, "test-request", body), signal, timeoutMs: 20_000, maxJsonBytes: 3 * 1024 * 1024 });
          if (!Number.isInteger(reply?.status) || reply.status < 200 || reply.status >= 600 ||
              (reply.status >= 300 && reply.status < 400) || typeof reply.body !== "string") throw new Error("Invalid response");
          const data = Buffer.from(reply.body, "base64");
          if (data.length > 2 * 1024 * 1024 || data.toString("base64") !== reply.body) throw new Error("Invalid response body");
          const response = Object.fromEntries(Object.entries(reply.headers).filter(([name, value]) =>
            responseFields.has(name) && typeof value === "string"));
          res.writeHead(reply.status, { ...response, "cache-control": "no-store" }).end(data);
        } catch {
          if (!res.destroyed && !res.headersSent) res.writeHead(502).end();
        } finally {
          active--;
        }
      });
      servers.push(server);
      server.maxConnections = 16;
      server.setTimeout(20_000);
      for (const event of ["connect", "upgrade"]) server.on(event, (_, socket) => socket.destroy());
      await once(server.listen(port, "127.0.0.1"), "listening", { signal: lifetime });
    }
    const prompt = "\nApproved test APIs for this run only. For local dev-server proxy targets or commands use the loopback base, preserving the path and query. Do not change tracked files. Browser fetch/XHR can use the original address. Cookies, redirects, upgrades and CONNECT are disabled.\n" +
      endpoints.map(({ origin, port }) => origin + " -> http://127.0.0.1:" + port).join("\n");
    return { close, prompt };
  } catch (error) {
    close();
    throw error;
  }
}
