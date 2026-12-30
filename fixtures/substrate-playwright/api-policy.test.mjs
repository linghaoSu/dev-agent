import assert from "node:assert/strict";
import test from "node:test";
import { reviewBrowserPolicy } from "../../docker/substrate-playwright-api.mjs";

const preview = "http://127.0.0.1:4173";
const allowed = ["https://*.api.example.invalid:*"];

async function route(policy, url, overrides) {
  const request = {
    url: () => url, resourceType: () => "fetch", isNavigationRequest: () => false,
    frame: () => ({ url: () => preview }), method: () => "GET",
    allHeaders: async () => ({ origin: preview }), postDataBuffer: () => null, ...overrides,
  };
  return policy.handler({
    request: () => request, continue: () => "local", abort: async reason => reason,
    fulfill: ({ status }) => status,
  });
}

test("only an explicit preview API allowlist miss identifies a denied origin for this owner", async t => {
  const policy = await reviewBrowserPolicy(preview, allowed);
  t.after(policy.close);
  const upstream = t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname === "/dns") throw new Error("ENOTFOUND");
    if (url.pathname === "/timeout") throw new DOMException("Timed out", "TimeoutError");
    if (url.pathname === "/tls") throw new Error("TLS handshake failed");
    const headers = url.pathname === "/cors" ? {} : { "access-control-allow-origin": preview };
    return new Response(null, { status: Number(url.pathname.slice(1)) || 200, headers });
  });
  const service = "https://one.api.example.invalid:8443";
  assert.equal(await route(policy, preview), "local");
  for (const status of [200, 403, 502]) assert.equal(await route(policy, service + "/" + status), status);
  for (const cause of ["dns", "timeout", "tls", "cors"]) {
    assert.equal(await route(policy, service + "/" + cause), "blockedbyclient");
  }
  const denied = "https://other.example.invalid";
  for (const url of ["https://192.0.2.1", "https://[::1]", "ftp://ftp.example.invalid", "https://user@other.example.invalid"]) {
    assert.equal(await route(policy, url), "blockedbyclient");
  }
  await route(policy, denied, { isNavigationRequest: () => true });
  await route(policy, denied, { resourceType: () => "image" });
  await route(policy, denied, { frame: () => ({ url: () => service }) });
  assert.deepEqual(policy.deniedTestApiOrigins, new Set());
  await Promise.all([denied + "/a?private=1", "https://OTHER.example.invalid:443/b", denied + ":8443",
    "http://other.example.invalid"].map(url => route(policy, url)));
  assert.deepEqual(policy.deniedTestApiOrigins, new Set([denied, denied + ":8443", "http://other.example.invalid"]));
  assert.equal(upstream.mock.callCount(), 7);
  const next = await reviewBrowserPolicy(preview, allowed);
  t.after(next.close);
  assert.deepEqual(next.deniedTestApiOrigins, new Set());
});
