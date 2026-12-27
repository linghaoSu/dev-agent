import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { SubstrateControlError } from "../packages/runner/src/substrate/control.ts";
import { checkReviewEgress } from "../apps/server/src/runtime/substrate/check-egress.ts";
import { checkAddonUpstreams } from "../apps/server/src/runtime/substrate/check-addon-upstreams.ts";
import type { ReceiverSample } from "../apps/server/src/runtime/substrate/check-receiver.ts";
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
    additionalReviews: [{
      project: { id: 13, pathWithNamespace: "other/private" }, reviewOrigin: "https://callback.example.test:8443",
      workerSelector: { pool: "demo" }, resources: {}, model: { provider: "codex-native-oauth" },
      checkoutSource: "review-pack-v1", images: { codex: image("a"), manager: image("b"), checkout: image("c") },
      playwright: { image: image("d"), codexImage: image("e"), previewOrigin: "http://127.0.0.1:4173" },
    }],
  }));
  return {
    SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: file, SUBSTRATE_ACTOR_JWT_ISSUER: "https://issuer.example.test",
    GITLAB_URL: "https://git.example.test", SERVER_EGRESS_PROXY: "socks5://relay.example.test:1080",
    SUBSTRATE_EGRESS_ALLOWED_HOSTS: "callback.example.test:8443,http://docs.example.test:8080",
  };
}

it("shows project choices without secrets, network activity or implicit changes to a second project", async () => {
  const env = await fixture();
  const file = env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE;
  const settings = JSON.parse(await readFile(file, "utf8"));
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  expect(await checkReviewEgress({ GITLAB_URL: env.GITLAB_URL }, "routes")).toContain("Unlisted projects use Docker");
  expect(await checkReviewEgress(env, "routes")).toContain("project=12 initial-review=substrate");
  settings.review.initialReviewBackend = "docker";
  settings.review.allowMrFixPlan = true;
  settings.review.approvedMrImplementation = { images: settings.review.images };
  settings.scopedMrImplementation = { project: { id: 14, pathWithNamespace: "group/isolated" },
    mergeRequestIid: 87, sourceBranch: "private-branch", headSha: "c".repeat(40), gitlabUserId: 9 };
  await writeFile(file, JSON.stringify(settings));
  const summary = await checkReviewEgress(env, "routes");
  expect(summary).toContain("project=12 initial-review=docker updated-review=docker mr-plan=substrate mr-implementation=substrate");
  expect(summary).toContain("project=13 initial-review=substrate updated-review=docker implementation=docker native-terminal=disabled");
  expect(summary).toContain("project=14 mr=!87");
  expect(summary).not.toMatch(/group\/|other\/|ate-secret|example\.test|private-branch|cccccccc|token|sha256/);
  settings.review.initialReviewBackend = "unknown";
  await writeFile(file, JSON.stringify(settings));
  await expect(checkReviewEgress(env, "routes")).rejects.toThrow(/configuration/);
  expect(request).not.toHaveBeenCalled();
});

it("compares both observed backends with the configured routes and probes each Server destination once", async () => {
  const { receiverReport } = await import("../apps/server/src/runtime/substrate/check-receiver.ts");
  const env = await fixture();
  const before = await readFile(env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE, "utf8");
  const { images } = JSON.parse(before).review;
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ keys: [key] })).mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  const name = "ci-review-" + "d".repeat(40);
  const old = [{ name: "CI_AGENT_REVIEW_ORIGIN", value: "https://old.private.test" }];
  const control = {
    getActor: vi.fn(async () => undefined), close: vi.fn(),
    getActorTemplate: vi.fn(async () => ({ metadata: { name, atespace: "demo", uid: "opaque-uid", version: "1" },
      containers: [
        { name: "coding-agent", image: "private-image" },
        { name: "gitlab-checkout", image: images.checkout, env: old },
        { name: "management", image: images.manager, env: old },
      ] })),
  };
  const report = await receiverReport(env, async () => new Map<number, ReceiverSample>([
    [12, { backend: "docker" as const }],
    [13, { backend: "substrate" as const, templateName: name, templateSpace: "demo" }],
  ]), () => control);
  const text = report.lines.join("\n");
  expect(report.blocked).toBe(false);
  expect(text).not.toContain("UNTESTED callback DNS");
  expect(text).toContain("project=12 latest initial review ran on docker, configured=substrate");
  expect(text).toContain("project=13 historical template: coding-agent, callback");
  expect(text).toContain("UNTESTED worker caches");
  expect(text).not.toMatch(/private-image|opaque-uid|old\.private|ate-secret|fixture-token|group\/fixture/);
  expect(control.getActor).toHaveBeenCalledTimes(1);
  expect(control.getActorTemplate).toHaveBeenCalledTimes(1);
  expect(control.getActorTemplate).toHaveBeenCalledWith({ name, atespace: "demo" });
  expect(control.close).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.map(call => String(call[0]))).toEqual([
    "https://issuer.example.test/openid/v1/jwks", "https://callback.example.test:8443/internal/substrate/run/input",
  ]);
  expect(await readFile(env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE, "utf8")).toBe(before);
});

it("separates unavailable template evidence from required TLS checks", async () => {
  const { receiverReport } = await import("../apps/server/src/runtime/substrate/check-receiver.ts");
  const env = await fixture();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ keys: [key] })).mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ keys: [key] }))
    .mockRejectedValueOnce(new TypeError("private host", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }));
  vi.stubGlobal("fetch", request);
  const name = "ci-review-" + "f".repeat(40);
  const sample = { backend: "substrate" as const, templateName: name, templateSpace: "demo" };
  const control = { getActor: vi.fn(async () => undefined), getActorTemplate: vi.fn(async () => { throw new Error("private access"); }), close: vi.fn() };
  const report = await receiverReport(env, async () => new Map([[12, sample], [13, sample]]), () => control);
  expect(report.blocked).toBe(false);
  expect(report.lines.join("\n")).toContain("historical template is unavailable");
  expect(control.getActorTemplate).toHaveBeenCalledTimes(1);
  const failure = await receiverReport(env, async () => new Map(), () => control);
  expect(failure.blocked).toBe(true);
  expect(failure.firstBlocker).toBe("network");
  expect(failure.lines.join("\n")).toContain("certificate name");
  expect(failure.lines.join("\n")).toContain("no unambiguous execution receipt");
  expect(JSON.stringify([report, failure])).not.toMatch(/private access|private host|fixture-token/);
  const docker = await receiverReport({ GITLAB_URL: env.GITLAB_URL }, async () => new Map(), () => { throw new Error(); });
  expect(docker.blocked).toBe(false);
  expect(request).toHaveBeenCalledTimes(4);
});

it("keeps a Server callback timeout blocking even with Control, issuer keys and an earlier Substrate receipt", async () => {
  const { receiverReport } = await import("../apps/server/src/runtime/substrate/check-receiver.ts");
  const env = await fixture();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ keys: [key] }))
    .mockRejectedValueOnce(new DOMException("private destination", "TimeoutError"));
  vi.stubGlobal("fetch", request);
  const report = await receiverReport(env, async () => new Map<number, ReceiverSample>([[12, { backend: "substrate" }]]),
    () => ({ getActor: async () => undefined, getActorTemplate: async () => undefined, close() {} }));
  const text = report.lines.join("\n");
  expect(report.firstBlocker).toBe("network");
  expect(report.blocked).toBe(true);
  expect(text).toContain("Issuer JWKS reachable");
  expect(text).toContain("latest initial review ran on substrate");
  expect(text).toContain("HTTPS probe timed out after 5 seconds");
  expect(text).toContain("Server -> Web ingress only");
  expect(text).toContain("Verify Actor -> cluster gateway -> Web ingress separately");
  expect(text).not.toMatch(/private destination|fixture-token|ate-secret/);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([[7, "authorization"], [16, "authorization"], [12, "version"]] as const)(
  "keeps Control status %i ahead of secondary network errors", async (code, category) => {
    const { receiverReport } = await import("../apps/server/src/runtime/substrate/check-receiver.ts");
    const env = await fixture();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private failure")));
    const result = await receiverReport(env, async () => new Map(), () => ({
      getActor: async () => { throw new SubstrateControlError("GetActor", code); },
      getActorTemplate: async () => undefined,
      close() {},
    }));
    expect(result.firstBlocker).toBe(category);
    expect(result.lines.join("\n")).toContain("BLOCKED [network operator]");
    expect(JSON.stringify(result)).not.toContain("private failure");
  },
);

it("lists Docker browser policy origins separately from review rules without contacting either network", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const result = await checkReviewEgress({
    GITLAB_URL: "https://git.example.test",
    PLAYWRIGHT_BROWSER_POLICY: JSON.stringify({
      proxyUrl: "http://relay.example.test:3000",
      projectOrigins: { 123456: ["https://app.example.test"], 654321: ["https://app.example.test", "https://api.example.test"] },
    }),
  }, "targets");
  expect(result).toContain("Server -> GitLab  https://git.example.test");
  expect(result).toContain("Docker browser -> proxy  http://relay.example.test:3000");
  expect(result.match(/app.example.test/g)).toHaveLength(1);
  expect(result).toContain("Docker browser via proxy -> https://api.example.test");
  expect(result).not.toMatch(/123456|654321|Review gateway/);
  expect(request).not.toHaveBeenCalled();
});

it("lists Control before enabling reviews and keeps the standalone issuer check strict", async () => {
  const env = { SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: "deploy/examples/substrate-external.json" };
  await expect(checkReviewEgress(env, "targets")).resolves.toContain(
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
  expect(result).toContain("Browser -> http://127.0.0.1:4173 (Actor loopback)");
  expect(result).toContain("Pending: check private DNS");
  expect(result).toContain("docs.example.test:8080 (HTTP)");
  expect(result).not.toMatch(/ate-secret|fixture-token|group\/fixture/);
  const bad = "https://user:secret@git.example.test";
  expect(() => parseGlobalEgressAllowedRules([bad])).toThrow(/^Invalid global Substrate egress host$/);
  await expect(checkReviewEgress({ ...env, SUBSTRATE_EGRESS_ALLOWED_HOSTS: bad }, "targets")).rejects.toThrow(/SUBSTRATE_EGRESS_ALLOWED_HOSTS/);
  expect(request).not.toHaveBeenCalled();
}, 20000);

it("lists the optional Issue browser once without changing gateway access or requiring a review browser", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const env = await fixture();
  const file = env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE;
  const settings = JSON.parse(await readFile(file, "utf8"));
  const { review, additionalReviews: [pack] } = settings;
  delete review.playwright;
  settings.additionalReviews = [];
  review.approvedIssueImplementation = { images: review.images };
  const targets = async () => {
    await writeFile(file, JSON.stringify(settings));
    return (await checkReviewEgress(env, "targets")).split("\n");
  };
  const disabled = await targets();
  expect(disabled.join("\n")).not.toContain("Actor loopback");
  const pin = (role: string, hex: string) => `registry.example.test/dev-agent-substrate-${role}@sha256:${hex.repeat(64)}`;
  review.approvedIssueImplementation.playwright = {
    image: pin("playwright", "d"), codexImage: pin("codex-playwright", "e"), managerImage: pin("manager", "f"),
    previewOrigin: "http://127.0.0.1:4173",
  };
  const loopback = "Browser -> http://127.0.0.1:4173 (Actor loopback)";
  const enabled = await targets();
  expect(enabled).toContain(loopback);
  expect(enabled.filter(line => line !== loopback)).toEqual(disabled);
  settings.additionalReviews = [pack];
  review.approvedIssueImplementation.playwright.directManagerImage = pin("manager", "7");
  expect((await targets()).filter(line => line.includes("Actor loopback"))).toEqual([loopback]);
  expect(request).not.toHaveBeenCalled();
});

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
  expect(preview).toContain("Affected review routes: 2");
  expect(preview).not.toMatch(/native terminal|scoped MR|review index scan|private review questions|Independent settings/);
  expect(preview).toContain("BLOCKED: the old callback remains reachable");
  expect(preview).not.toMatch(/ate-secret|fixture-token|group\/fixture|other\/private/);
  const clean = { ...env, SUBSTRATE_EGRESS_ALLOWED_HOSTS: "" };
  const change = await checkReviewEgress(clean, { reviewOrigin: "https://next.example.test" });
  expect(change).not.toMatch(/BLOCKED|TLS passthrough/);
  const same = await checkReviewEgress(clean, { reviewOrigin: "https://callback.example.test:8443" });
  expect(same).toContain("Offline comparison only. Configured review callback URL unchanged.");
  expect(same).toContain("UNTESTED callback DNS, TLS and gateway routing");
  expect(same).toContain("targets --callback");
  await expect(checkReviewEgress(env, { reviewOrigin: env.GITLAB_URL })).rejects.toThrow(/review origins/);
  await expect(checkReviewEgress(env, "targets")).resolves.toBe(before);
  expect(request).not.toHaveBeenCalled();
});

it("previews only the configured users of the review callback and identifies independent origins left behind", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const env = { ...await fixture(), SUBSTRATE_EGRESS_ALLOWED_HOSTS: "" };
  const file = env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE;
  const settings = JSON.parse(await readFile(file, "utf8"));
  const { review, additionalReviews: [pack] } = settings;
  const { images, reviewOrigin, workerSelector, resources, model, project } = review;
  Object.assign(review, { allowUpdatedReview: true, indexImage: images.manager, allowMrFixPlan: true,
    approvedMrImplementation: { images }, privateQuestion: { codexImage: images.codex } });
  settings.session = {
    images: { session: images.codex, checkout: images.checkout }, routerOrigin: "https://router.private.test",
    routerCaFile: "/private/ca", routerCertFile: "/private/cert", routerKeyFile: "/private/key", capabilityKeyFile: "/private/capability",
  };
  Object.assign(pack, { sessionImages: settings.session.images, allowUpdatedReview: true });
  settings.additionalReviews.push({
    project: { id: 15, pathWithNamespace: "other/indexed" }, reviewOrigin, workerSelector, resources, model, images,
    gitlabCredentialUri: "ate-secret://k8s.io/demo/other/read", allowUpdatedReview: true, indexImage: images.manager,
  });
  settings.scopedMrImplementation = { project: { id: 14, pathWithNamespace: "group/isolated" },
    mergeRequestIid: 87, sourceBranch: "private-branch", headSha: "c".repeat(40), gitlabUserId: 900123 };
  const scan = { project, workerSelector, resources, image: images.manager, gitlabReadCredentialUri: "ate-secret://k8s.io/demo/scan/read" };
  settings.dependencyScan = { ...scan, scanOrigin: reviewOrigin + "/" };
  settings.viewDiff = { ...scan, viewDiffOrigin: reviewOrigin };
  settings.viewHover = { ...scan, viewHoverOrigin: "https://callback.example.test:9443" };
  const original = JSON.stringify(settings);
  await writeFile(file, original);
  const output = await checkReviewEgress(env, { reviewOrigin: "https://next.example.test" });
  expect(output.split("\n").filter(line => line.startsWith("Affected "))).toEqual([
    "Affected review routes: 3 (review.reviewOrigin and additionalReviews[*].reviewOrigin).",
    "Affected native terminal callbacks: project=12, project=13",
    "Affected scoped MR plan and implementation: project=14 mr=!87",
    "Affected private review questions: project=12",
    "Affected review index scan: project=12",
    "Affected review index scan: project=15",
  ]);
  expect(output).toContain("Independent settings still using the old origin: dependencyScan.scanOrigin, viewDiff.viewDiffOrigin.");
  expect(output).not.toMatch(/BLOCKED|viewHover|router|private-branch|\/private\/|ate-secret|group\/|other\/|900123|cccccccc|sha256|token/i);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(request).not.toHaveBeenCalled();
});

it("flags a GitLab hostname collision on another port only for roles requiring distinct hosts", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const env = { ...await fixture(), SUBSTRATE_EGRESS_ALLOWED_HOSTS: "" };
  const file = env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE;
  const settings = JSON.parse(await readFile(file, "utf8"));
  delete settings.additionalReviews;
  const origin = { reviewOrigin: env.GITLAB_URL + ":8443" };
  const preview = async () => {
    await writeFile(file, JSON.stringify(settings));
    return checkReviewEgress(env, origin);
  };
  const { review } = settings;
  review.indexImage = review.images.manager;
  expect(await preview()).not.toMatch(/BLOCKED|review index scan/);
  review.allowUpdatedReview = true;
  expect(await preview()).toContain("BLOCKED");
  review.allowUpdatedReview = false;
  review.allowMrFixPlan = true;
  review.approvedMrImplementation = { images: review.images };
  settings.scopedMrImplementation = { project: { id: 14, pathWithNamespace: "group/isolated" },
    mergeRequestIid: 87, sourceBranch: "private-branch", headSha: "c".repeat(40), gitlabUserId: 9 };
  expect(await preview()).toContain("BLOCKED");
  expect(request).not.toHaveBeenCalled();
});

it("checks the configured issuer only and reports the failed stage without echoing private values", async () => {
  const env = await fixture();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ keys: [key] }))
    .mockResolvedValueOnce(new Response("private gateway response", { status: 404 }))
    .mockResolvedValueOnce(Response.json({ keys: [] }));
  vi.stubGlobal("fetch", request);
  const issuer = await checkReviewEgress(env, "issuer");
  expect(issuer).toContain("Issuer JWKS reachable");
  expect(issuer).toContain("UNTESTED callback DNS, TLS and gateway routing");
  expect(issuer).toContain("targets --callback");
  expect(request).toHaveBeenCalledTimes(1);
  expect(String(request.mock.calls[0][0])).toBe("https://issuer.example.test/openid/v1/jwks");
  await expect(checkReviewEgress(env, "callback")).rejects.toThrow(/HTTP 404/);
  await expect(checkReviewEgress(env, "issuer")).rejects.toThrow(/issuer HTTPS/);
  await expect(checkReviewEgress({ ...env, SERVER_EGRESS_PROXY_AUTH_FILE: "/missing/secret" }, "issuer"))
    .rejects.toThrow("Substrate egress check failed. Check model proxy configuration and authentication file.");
  expect(request).toHaveBeenCalledTimes(3);
});

it("checks enabled addon gateways only, through the Server proxy without account headers, redirects or inference", async () => {
  const image = "registry.example.test/addon@sha256:" + "b".repeat(64);
  const agy = { id: "addon-agy", displayName: "AGY", login: ["apikey"], image, substrateGeminiImage: image };
  const ink = { id: "addon-ink", displayName: "Ink", login: ["interactive"], image, substrateAnthropicImage: image };
  const env = { ...await fixture(), GITLAB_FE_PR_TOKEN: "private-fixture",
    CODING_AGENT_ADDONS: JSON.stringify([agy, { ...ink, operations: ["implementation"] }]) };
  const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", request);
  const result = await checkAddonUpstreams(env);
  expect(result).toContain("configured proxy");
  expect(result).toContain("HTTPS reached (HTTP 404)");
  expect(result).not.toMatch(/private-fixture|relay\.example|anthropic/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("https://generativelanguage.googleapis.com/", {
    method: "HEAD", credentials: "omit", redirect: "manual", signal: expect.any(AbortSignal), dispatcher: expect.anything(),
  });
  request.mockClear();
  await expect(checkAddonUpstreams({ ...env, CODING_AGENT_ADDONS: JSON.stringify([{ ...ink, operations: ["session"] }]) }))
    .resolves.toContain("No requests made");
  await expect(checkAddonUpstreams({ ...env, SUBSTRATE_EGRESS_ALLOWED_HOSTS: "generativelanguage.googleapis.com:443" }))
    .rejects.toThrow("direct Actor access");
  await expect(checkAddonUpstreams({ ...env, SERVER_EGRESS_PROXY_AUTH_FILE: "/missing/private-fixture" }))
    .rejects.toThrow("model proxy settings");
  await expect(checkAddonUpstreams({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" })).rejects.toThrow("certificate verification");
  expect(request).not.toHaveBeenCalled();

  request.mockRejectedValueOnce(new TypeError("private-fixture", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }))
    .mockResolvedValueOnce(Response.redirect("https://private-fixture.example.test"));
  const both = { ...env, CODING_AGENT_ADDONS: JSON.stringify([agy, ink, { ...ink, id: "addon-pen" }]) };
  await expect(checkAddonUpstreams(both)).rejects.toThrow(/TLS certificate[\s\S]+api\.anthropic\.com[\s\S]+HTTP 302/);
  expect(request.mock.calls.map(([url]) => url)).toEqual(["https://generativelanguage.googleapis.com/", "https://api.anthropic.com/"]);
});

it("probes only the approved callback route anonymously and separates DNS, routing and authorization failures", async () => {
  const env = await fixture();
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockRejectedValueOnce(new TypeError("private address", { cause: { code: "ENOTFOUND" } }))
    .mockRejectedValueOnce(new TypeError("private name", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }))
    .mockResolvedValueOnce(new Response("private gateway response", { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.redirect("https://login.example.test/private"))
    .mockResolvedValueOnce(new Response("login", { status: 401, headers: { "content-type": "text/html" } }));
  vi.stubGlobal("fetch", request);
  await expect(checkReviewEgress(env, "callback")).resolves.toContain("Anonymous callback rejected (HTTP 401)");
  for (const hint of ["DNS resolution", "certificate name", "/internal/substrate/ route", "ingress permissions", "login redirects", "login redirects"]) {
    await expect(checkReviewEgress(env, "callback")).rejects.toThrow(hint);
  }
  expect(request).toHaveBeenCalledTimes(7);
  for (const [url, options] of request.mock.calls) {
    expect(String(url)).toBe("https://callback.example.test:8443/internal/substrate/run/input");
    expect(options).toEqual({ credentials: "omit", redirect: "manual", signal: expect.any(AbortSignal) });
  }
});
