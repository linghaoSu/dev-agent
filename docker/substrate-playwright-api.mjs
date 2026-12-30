import { filterIpResponse, ipApiUrl, validateIpRequest } from "./substrate-playwright-ip.mjs";
import { once } from "node:events";
import { isIP } from "node:net";
import { createServer, request as forward } from "node:http";

const maxApiOrigins = 8;

// Arguments come from the immutable Actor template, never the repository.
function destination(value) {
  const all = value.endsWith(":*");
  const text = all ? value.slice(0, -2) : value;
  const url = new URL(text);
  if (!["https:", "http:"].includes(url.protocol) || url.origin !== text ||
      !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname) || (isIP(url.hostname) && all)) throw new Error("Invalid API origin");
  if (isIP(url.hostname)) return target => target.origin === url.origin;
  return target => !isIP(target.hostname) && target.protocol === url.protocol && (all || target.port === url.port) &&
    (url.hostname === target.hostname || (url.hostname.startsWith("*.") && target.hostname.indexOf(".") > 0 &&
      target.hostname.slice(target.hostname.indexOf(".")) === url.hostname.slice(1)));
}

function permitCors(response, origin, credentials) {
  const allowed = response.headers.get("access-control-allow-origin");
  return (allowed === origin && (!credentials || response.headers.get("access-control-allow-credentials") === "true")) ||
    (allowed === "*" && !credentials);
}

// Browser routing may synthesize OPTIONS, and a fulfilled response can be
// given implicit CORS headers. Validate the actual API response independently.
async function requestApi(request, target, preview, index, raw) {
  const ip = isIP(target.hostname) === 4;
  const url = ip ? ipApiUrl(target, index) : target;
  const body = request.postDataBuffer();
  if (ip) validateIpRequest(raw, body, preview);
  const method = request.method();
  const headers = new Headers({ origin: preview });
  const custom = [];
  for (const [name, value] of Object.entries(raw)) {
    if (/^(?:sec-|proxy-|host$|connection$|origin$|referer$|accept-encoding$|user-agent$|content-length$)/i.test(name)) continue;
    headers.set(name, value);
    if (["accept", "accept-language", "content-language", "cookie"].includes(name)) continue;
    if (name === "content-type" && /^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(;|$)/i.test(value)) continue;
    custom.push(name.toLowerCase());
  }
  const credentials = headers.has("cookie");
  const options = { redirect: "error", signal: AbortSignal.timeout(20_000) };
  if (custom.length || !["GET", "HEAD", "POST"].includes(method)) {
    const check = await fetch(url, { ...options, method: "OPTIONS", headers: {
      origin: preview, "access-control-request-method": method,
      ...(custom.length && { "access-control-request-headers": custom.join(",") }),
    } });
    await check.body?.cancel();
    const permits = (name, value) => {
      const grants = (check.headers.get(name) ?? "").toLowerCase().split(",").map(v => v.trim());
      return grants.includes(value.toLowerCase()) || (!credentials && value !== "authorization" && grants.includes("*"));
    };
    if (!check.ok || !permitCors(check, preview, credentials) ||
        (!["GET", "HEAD", "POST"].includes(method) && !permits("access-control-allow-methods", method)) ||
        !custom.every(name => permits("access-control-allow-headers", name))) throw new Error("Preflight denied");
  }
  const response = await fetch(url, { ...options, method, headers, body });
  if ((ip && response.status >= 300 && response.status < 400) || !permitCors(response, preview, credentials)) {
    await response.body?.cancel();
    throw new Error("API response denied");
  }
  const chunks = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.length;
    if (size > (ip ? 2 : 8) * 1024 * 1024) throw new Error("API response too large");
    chunks.push(chunk);
  }
  const reply = new Headers(response.headers);
  for (const key of ["content-encoding", "content-length", "transfer-encoding", "connection"]) reply.delete(key);
  return { status: response.status, headers: ip ? filterIpResponse(reply) : Object.fromEntries(reply), body: Buffer.concat(chunks) };
}

export async function reviewBrowserPolicy(preview, args) {
  const local = route => new URL(route.request().url()).origin === preview;
  if (!args.length) return { handler: route => local(route) ? route.continue() : route.abort("blockedbyclient") };
  if (preview !== "http://127.0.0.1:4173" || args.length > maxApiOrigins) throw new Error("Unexpected test API access");
  const allowed = args.map(destination);
  const deniedTestApiOrigins = new Set();
  // Chromium does not route subsequent redirect hops through Playwright.
  // Deny all direct network paths except the preview, including redirects
  // from the local app, popups, scripts and iframe navigations.
  // Playwright can force even loopback through the Chromium proxy. Forward
  // that one origin to a fixed socket without relying on bypass rule order.
  const deny = createServer((req, res) => {
    if (!req.url.startsWith(preview + "/") || req.headers.host !== "127.0.0.1:4173") {
      res.destroy();
      return;
    }
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = forward({
      hostname: "127.0.0.1", port: 4173, path: req.url.slice(preview.length), method: req.method,
      headers, agent: false,
    }, response => {
      response.on("error", () => res.destroy());
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  for (const event of ["connect", "upgrade"]) deny.on(event, (_req, socket) => socket.destroy());
  await once(deny.listen(0, "127.0.0.1"), "listening");
  return {
    deniedTestApiOrigins,
    proxy: { server: "http://127.0.0.1:" + deny.address().port, bypass: "<-loopback>" },
    close: () => deny.close(),
    async handler(route) {
      if (local(route)) return route.continue();
      const request = route.request();
      try {
        const target = new URL(request.url());
        const index = allowed.findIndex(matches => matches(target));
        if (!target.username && !target.password && !request.isNavigationRequest() &&
            ["fetch", "xhr"].includes(request.resourceType()) &&
            new URL(request.frame().url()).origin === preview) {
          const raw = await request.allHeaders();
          if (raw.origin !== preview) throw new Error("Unexpected preview origin");
          if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method())) throw new Error("Unsupported API method");
          if (index >= 0) return await route.fulfill(await requestApi(request, target, preview, index, raw));
          // A browser allowlist miss is observable here. Transport and CORS failures share the same abort below.
          if (deniedTestApiOrigins.size < maxApiOrigins && ["https:", "http:"].includes(target.protocol) &&
              target.port !== "0" && !isIP(target.hostname) && target.hostname.length <= 253 && target.hostname.includes(".") &&
              target.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
            deniedTestApiOrigins.add(target.origin);
          }
        }
      } catch { /* Never return request data or transport errors to the app. */ }
      return route.abort("blockedbyclient").catch(() => {});
    },
  };
}
