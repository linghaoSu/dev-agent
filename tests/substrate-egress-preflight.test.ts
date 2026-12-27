import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { checkReviewEgress } from "../apps/server/src/runtime/substrate/check-egress.ts";
import { parseGlobalEgressAllowedRules } from "../apps/server/src/runtime/substrate/review-config.ts";

afterEach(() => { vi.unstubAllGlobals(); });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "egress-preflight-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json");
  const image = (hex: string) => "registry.example.test/review@sha256:" + hex.repeat(64);
  await writeFile(file, JSON.stringify({
    address: "gateway.example.test:443", authority: "control.example.test", atespace: "demo", tokenFile: "/private/fixture-token",
    review: {
      project: { id: 12, pathWithNamespace: "group/fixture" }, reviewOrigin: "https://callback.example.test:8443",
      workerSelector: { pool: "demo" }, resources: {}, model: { provider: "codex-native-oauth" },
      gitlabCredentialUri: "ate-secret://k8s.io/demo/gitlab/read",
      playwright: { image: image("d"), codexImage: image("e"), previewOrigin: "https://preview.example.test:9443" },
      images: { codex: image("a"), manager: image("b"), checkout: image("c") },
    },
  }));
  return {
    SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: file, SUBSTRATE_ACTOR_JWT_ISSUER: "https://issuer.example.test",
    GITLAB_URL: "https://git.example.test", SERVER_EGRESS_PROXY: "socks5://relay.example.test:1080",
    SUBSTRATE_EGRESS_ALLOWED_HOSTS: "callback.example.test:8443,http://docs.example.test:8080",
  };
}

it("lists Control alone before enabling reviews and keeps the standalone issuer check strict", async () => {
  const env = { SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: "deploy/examples/substrate-external.json" };
  await expect(checkReviewEgress(env, "targets")).resolves.toBe(
    "Server -> Control  gateway.example.invalid:443 (TLS gRPC, SNI control.example.invalid)\nNo review routes configured.");
  await expect(checkReviewEgress(env, "issuer")).rejects.toThrow("review configuration");
});

it("prints the effective review destinations offline without exposing credential references", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const env = await fixture();
  const { stdout: result } = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "src/runtime/substrate/check-egress.ts", "--targets"],
    { cwd: "apps/server", env: { PATH: process.env.PATH, ...env }, timeout: 15000 });
  expect(result.trim()).toBe(await checkReviewEgress(env, "targets"));
  expect(result).toContain("gateway.example.test:443 (TLS gRPC, SNI control.example.test)");
  expect(result).toContain("socks5://relay.example.test:1080");
  expect(result).toContain("callback.example.test:8443 (HTTPS + Actor JWT)");
  expect(result.match(/callback.example.test/g)).toHaveLength(1);
  expect(result).toContain("git.example.test:443 (HTTPS + credential)");
  expect(result).toContain("Browser via review gateway -> preview.example.test:9443 (TLS passthrough)");
  expect(result).toContain("docs.example.test:8080 (HTTP)");
  expect(result).not.toMatch(/ate-secret|fixture-token|group\/fixture/);
  const bad = "https://user:secret@git.example.test";
  expect(() => parseGlobalEgressAllowedRules([bad])).toThrow(/^Invalid global Substrate egress host$/);
  await expect(checkReviewEgress({ ...env, SUBSTRATE_EGRESS_ALLOWED_HOSTS: bad }, "targets")).rejects.toThrow(/SUBSTRATE_EGRESS_ALLOWED_HOSTS/);
  expect(request).not.toHaveBeenCalled();
}, 20000);

it("previews the exact callback diff offline, including stale generic allowances, without changing live routes", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const env = await fixture();
  const before = await checkReviewEgress(env, "targets");
  const preview = await checkReviewEgress(env, { reviewOrigin: "https://next.example.test" });
  expect(preview.split("\n").filter(line => /^[+-]/.test(line))).toEqual([
    "- Web ingress  https://callback.example.test:8443/internal/substrate/",
    "+ Web ingress  https://next.example.test/internal/substrate/",
    "- Review gateway -> callback.example.test:8443 (HTTPS + Actor JWT)",
    "+ Review gateway -> next.example.test:443 (HTTPS + Actor JWT)",
    "+ Review gateway -> callback.example.test:8443 (TLS passthrough)",
  ]);
  expect(preview).not.toMatch(/ate-secret|fixture-token|group\/fixture/);
  await expect(checkReviewEgress(env, { reviewOrigin: env.GITLAB_URL })).rejects.toThrow(/review origins/);
  await expect(checkReviewEgress(env, "targets")).resolves.toBe(before);
  expect(request).not.toHaveBeenCalled();
});

it("checks the configured issuer only and reports the failed stage without echoing private values", async () => {
  const env = await fixture();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ keys: [key] }))
    .mockResolvedValueOnce(Response.json({ keys: [] }));
  vi.stubGlobal("fetch", request);
  await expect(checkReviewEgress(env, "issuer")).resolves.toContain("Issuer JWKS reachable");
  expect(String(request.mock.calls[0][0])).toBe("https://issuer.example.test/openid/v1/jwks");
  await expect(checkReviewEgress(env, "issuer")).rejects.toThrow(/issuer HTTPS/);
  await expect(checkReviewEgress({ ...env, SERVER_EGRESS_PROXY_AUTH_FILE: "/missing/secret" }, "issuer"))
    .rejects.toThrow("Substrate egress check failed. Check model proxy configuration and authentication file.");
  expect(request).toHaveBeenCalledTimes(2);
});

it("probes only the approved callback route anonymously and separates DNS, routing and authorization failures", async () => {
  const env = await fixture();
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockRejectedValueOnce(new TypeError("private address", { cause: { code: "ENOTFOUND" } }))
    .mockResolvedValueOnce(new Response("private gateway response", { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.redirect("https://login.example.test/private"))
    .mockResolvedValueOnce(new Response("login", { status: 401, headers: { "content-type": "text/html" } }));
  vi.stubGlobal("fetch", request);
  await expect(checkReviewEgress(env, "callback")).resolves.toContain("Anonymous callback rejected (HTTP 401)");
  for (const hint of ["DNS resolution", "/internal/substrate/ route", "ingress permissions", "login redirects", "login redirects"]) {
    await expect(checkReviewEgress(env, "callback")).rejects.toThrow(hint);
  }
  expect(request).toHaveBeenCalledTimes(6);
  for (const [url, options] of request.mock.calls) {
    expect(String(url)).toBe("https://callback.example.test:8443/internal/substrate/run/input");
    expect(options).toEqual({ credentials: "omit", redirect: "manual", signal: expect.any(AbortSignal) });
  }
});
