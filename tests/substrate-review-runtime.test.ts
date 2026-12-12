import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import { parseSubstrateDeploymentConfig, readSubstrateSessionRouter, reviewEgressSettings } from "../apps/server/src/runtime/substrate/review-config.ts";
import { dependencyScanActorPlan, loadSubstrateRuntime, reviewActorPlan, viewDiffActorPlan } from "../apps/server/src/runtime/substrate/review-runtime.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { SubstrateControlError, type SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";

const cleanup = { address: "control.example.invalid:443", atespace: "trial", tokenFile: "/run/secrets/substrate-token" };
const pin = (name: string, hex: string) => `ghcr.io/example/${name}@sha256:${hex.repeat(64)}`;
const review = {
  project: { id: 17, pathWithNamespace: "example/trial" },
  reviewOrigin: "https://review.example.invalid:8443",
  workerSelector: { runtime: "gvisor" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 },
  images: { codex: pin("codex", "a"), checkout: pin("checkout", "b"), manager: pin("manager", "c") },
  gitlabCredentialUri: "ate-secret://k8s.io/fixtures/gitlab/read",
  model: { provider: "openai-api-key-fixture" as const, credentialUri: "ate-secret://k8s.io/fixtures/model/key" },
};

describe("Substrate review runtime composition", () => {
  it("keeps existing cleanup-only configuration and rejects mixed connection fields", () => {
    expect(parseSubstrateDeploymentConfig(cleanup)).toEqual({ cleanup });
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review })).toEqual({ cleanup, review });
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, insecure: true, review })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, wildcardHost: "*" } })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, model: { ...review.model, provider: "codex-native-oauth" } } })).toThrow();
  });

  it("opts into a native Session only with a private mTLS router and the configured OAuth review project", () => {
    const oauth = { ...review, model: { provider: "codex-native-oauth" as const } };
    const session = {
      routerOrigin: "https://router.example.invalid", routerCaFile: "/run/secrets/router-ca.pem",
      routerCertFile: "/run/secrets/router-client.pem", routerKeyFile: "/run/secrets/router-key.pem",
      capabilityKeyFile: "/run/secrets/session-key", images: { session: pin("session", "d"), checkout: pin("checkout", "b") },
    };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session }).session).toEqual(session);
    const dependencyScan = { project: review.project, workerSelector: review.workerSelector, resources: review.resources,
      scanOrigin: "https://scan.example.invalid", image: pin("scan", "e"), gitlabReadCredentialUri: review.gitlabCredentialUri };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session, dependencyScan }))
      .toEqual({ cleanup, review: oauth, session, dependencyScan });
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, session })).toThrow("OAuth review project");
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review, session })).toThrow("OAuth review project");
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session: {
      ...session, routerOrigin: "http://router.example.invalid",
    } })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session: {
      ...session, routerKeyFile: "relative-path.pem",
    } })).toThrow();
  });

  it("reads the rotated router identity on new channels and refuses a missing identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "router-renewal-"));
    const bundle = join(directory, "identity.pem");
    const secret = join(directory, "capability");
    const ca = join(directory, "ca.pem");
    try {
      await writeFile(bundle, "first");
      await writeFile(secret, Buffer.alloc(32, 1));
      await writeFile(ca, "ca");
      const router = await readSubstrateSessionRouter({
        routerOrigin: "https://router.example.invalid", routerCaFile: ca,
        routerCertFile: bundle, routerKeyFile: bundle, capabilityKeyFile: secret,
        images: { session: pin("session", "d"), checkout: pin("checkout", "b") },
      });
      const original = await router.readEndpoint();
      await writeFile(bundle, "renewed");
      const next = await router.readEndpoint();
      expect(original.tls.cert.toString()).toBe("first");
      expect(next.tls.cert.toString()).toBe("renewed");
      expect(next.tls.key).toBe(next.tls.cert);
      await rm(bundle);
      await expect(router.readEndpoint()).rejects.toThrow("router credentials could not be loaded");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("registers private Session intake on a configured runtime alongside native review indexing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ci-agent-session-runtime-"));
    const app = Fastify();
    const configFile = join(directory, "runtime.json");
    const ca = join(directory, "router-ca.pem"), cert = join(directory, "router-client.pem");
    const key = join(directory, "router-key.pem"), secret = join(directory, "session-key");
    const session = {
      routerOrigin: "https://router.example.invalid", routerCaFile: ca, routerCertFile: cert,
      routerKeyFile: key, capabilityKeyFile: secret, images: { session: pin("session", "d"), checkout: pin("checkout", "b") },
    };
    const oauth = { ...review, model: { provider: "codex-native-oauth" as const },
      allowUpdatedReview: true, indexImage: pin("review-index", "e") };
    const input = { configFile, gitlabBaseUrl: "https://gitlab.example.invalid", issuer: "https://issuer.example.invalid",
      db: {} as Parameters<typeof loadSubstrateRuntime>[0]["db"], store: new InMemoryStore(), onCleanupError: vi.fn(),
      gitlab: { getProject: async () => ({ id: review.project.id, path_with_namespace: review.project.pathWithNamespace }),
        getMergeRequest: async () => { throw new Error("Unexpected GitLab request"); },
        getBranchHeadSha: async () => { throw new Error("Unexpected GitLab request"); } },
    };
    const load = async (settings: object) => {
      await writeFile(configFile, JSON.stringify(settings));
      return loadSubstrateRuntime(input);
    };
    try {
      const disabled = await load({ ...cleanup, review: oauth });
      try {
        expect(disabled.interactive).toBeUndefined();
        expect(disabled.reviewIndexReceipts).toBeDefined();
      } finally { await disabled.close(); }
      await Promise.all([writeFile(ca, "synthetic-ca"), writeFile(cert, "synthetic-cert"),
        writeFile(key, "synthetic-key"), writeFile(secret, Buffer.alloc(32, 1))]);
      const configured = await load({ ...cleanup, review: oauth, session });
      try {
        expect(configured.reviewIndexReceipts).toBeDefined();
        expect(configured.interactive?.sessions.acceptsProject(review.project.id)).toBe(true);
        expect(configured.interactive?.sessions.acceptsProject(review.project.id + 1)).toBe(false);
        configured.interactive?.register(app);
        expect((await app.inject({ method: "POST", url: "/internal/substrate/session/bootstrap" })).statusCode).toBe(401);
        expect((await app.inject({ url: "/internal/substrate/session/checkout" })).statusCode).toBe(401);
      } finally { await configured.close(); }
      await writeFile(secret, Buffer.alloc(31, 1));
      await expect(load({ ...cleanup, review: oauth, session })).rejects.toThrow("router credentials could not be loaded");
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("builds only the three exact TLS rules and uses secret references", () => {
    const gitlab = "https://gitlab.example.invalid";
    const { rules } = reviewEgressSettings(review, gitlab);
    expect(rules.map(rule => [rule.https?.hostnames, rule.https?.ports?.numbers])).toEqual([
      [["review.example.invalid"], [8443]], [["gitlab.example.invalid"], [443]], [["api.openai.com"], [443]],
    ]);
    expect(rules[0]?.https?.effects?.replaceHeaders).toEqual([{
      header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" },
    }]);
    expect(rules[1]?.https?.effects?.replaceHeaders).toEqual([{
      header: "Authorization", prefix: "Basic ", credentialUri: review.gitlabCredentialUri,
    }]);
    expect(rules[2]?.https?.effects?.replaceHeaders[0]?.credentialUri).toBe(review.model.credentialUri);
    expect(() => reviewEgressSettings(review, review.reviewOrigin)).toThrow("distinct");
    expect(() => reviewEgressSettings({ ...review, gitlabCredentialUri: "synthetic-raw-value" }, gitlab)).toThrow("secret reference");
  });

  it("keeps the Browser image and preview route scoped to Codex MR reviews", async () => {
    const playwright = { image: pin("playwright", "d"), codexImage: pin("codex-browser", "e"),
      previewOrigin: "https://preview.example.invalid:8445" };
    const settings = { ...review, playwright };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: settings }).review?.playwright).toEqual(playwright);
    const gitlab = "https://gitlab.example.invalid";
    const { rules } = reviewEgressSettings(settings, gitlab);
    expect(rules.at(-1)).toEqual({ tlsPassthrough: { hostnames: ["preview.example.invalid"], ports: { numbers: [8445] } } });
    expect(reviewEgressSettings({ ...settings, playwright: { ...playwright, previewOrigin: "http://127.0.0.1:3000" } }, gitlab).rules)
      .toEqual(reviewEgressSettings(review, gitlab).rules);
    expect(() => reviewEgressSettings({ ...settings, playwright: { ...playwright, previewOrigin: "https://gitlab.example.invalid:444" } },
      gitlab)).toThrow("separate");

    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const control = { getActorTemplate: vi.fn(async () => undefined), createActorTemplate };
    const signal = new AbortController().signal;
    const { plan, usesPlaywright, previewOriginFor } = reviewActorPlan(control, cleanup.atespace, settings, gitlab);
    const task = { agent: "codex", trigger: "MR_ASSIGNED_REVIEW" } as Task;
    expect(usesPlaywright(task)).toBe(true);
    expect(previewOriginFor(task)).toBe(playwright.previewOrigin);
    expect(previewOriginFor({ ...task, trigger: "MR_FIX_PLAN" })).toBeUndefined();
    expect(previewOriginFor({ ...task, agent: "claude" })).toBeUndefined();
    expect(usesPlaywright({ ...task, trigger: "MR_FIX_PLAN" })).toBe(false);
    expect(usesPlaywright({ ...task, agent: "claude" })).toBe(false);
    const browser = await plan(task, undefined, signal);
    const ordinary = await plan({ ...task, trigger: "MR_FIX_PLAN" }, undefined, signal);
    expect(browser.templateVersion).not.toBe(ordinary.templateVersion);
    expect(browser.rules).toEqual(rules);
    expect(ordinary.rules).toEqual(reviewEgressSettings(review, gitlab).rules);
    expect(createActorTemplate.mock.calls.map(([spec]) => spec.containers.map(container => container.image))).toEqual([
      [playwright.codexImage, review.images.checkout, review.images.manager, playwright.image],
      [review.images.codex, review.images.checkout, review.images.manager],
    ]);
    expect(() => reviewActorPlan(control, cleanup.atespace,
      { ...settings, playwright: { ...playwright, codexImage: review.images.codex } }, gitlab)).toThrow("separately pinned");
  });

  it("reads back a concurrently created matching template and refuses changed versions on restart", async () => {
    let posted: SubstrateActorTemplateSpec | undefined;
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => {
      posted = template;
      throw new SubstrateControlError("CreateActorTemplate", 6);
    });
    const getActorTemplate = vi.fn(async () => posted && ({
      ...posted, metadata: { ...posted.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const runtime = reviewActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace, review, "https://gitlab.example.invalid");
    const signal = new AbortController().signal;
    const plan = await runtime.plan(undefined, undefined, signal);
    expect(plan.actorTemplate).toEqual(posted?.metadata);
    expect(createActorTemplate).toHaveBeenCalledTimes(1);
    expect(getActorTemplate).toHaveBeenCalledTimes(2);
    await expect(runtime.plan(undefined, { templateVersion: "old" }, signal)).rejects.toThrow("different template version");
  });

  it("routes OAuth only via the Actor-JWT intake and puts the frozen model in the template", async () => {
    const oauth = { ...review, model: { provider: "codex-native-oauth" as const } };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: oauth }).review).toEqual(oauth);
    const getActorTemplate = vi.fn(async () => undefined);
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const runtime = reviewActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace, oauth, "https://gitlab.example.invalid");
    const signal = new AbortController().signal;
    await expect(runtime.plan(undefined, undefined, signal)).rejects.toThrow("saved Codex OAuth model binding");
    expect(getActorTemplate).not.toHaveBeenCalled();
    const task = { payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth",
      credentialId: "synthetic-server-credential-id", model: "fixture-model", modelEffort: "medium" } } } as Task;
    const plan = await runtime.plan(task, undefined, signal);
    expect(plan.rules.map(rule => rule.https?.hostnames)).toEqual([["review.example.invalid"], ["gitlab.example.invalid"]]);
    const [template] = createActorTemplate.mock.calls[0]!;
    expect(template.containers.find(container => container.name === "coding-agent")?.env).toEqual(expect.arrayContaining([
      { name: "CODEX_CA_CERTIFICATE", value: "/run/ci-agent-trust/roots.pem" },
      { name: "CI_AGENT_CODEX_GATEWAY_ORIGIN", value: "https://review.example.invalid:8443" },
      { name: "CI_AGENT_CODEX_MODEL", value: "fixture-model" },
      { name: "CI_AGENT_CODEX_EFFORT", value: "medium" },
    ]));
    expect(JSON.stringify(template)).not.toContain("synthetic-server-credential-id");
    const first: Task = { ...task, id: "first", trigger: "SLASH_REVIEW", agent: "codex", generation: 1,
      triggerActor: { gitlabUserId: 7, username: "owner" }, project: review.project,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" } };
    const second: Task = { ...first, id: "next", trigger: "MR_UPDATED_REVIEW" };
    const one = await runtime.plan(first, undefined, signal);
    const two = await runtime.plan(second, undefined, signal);
    expect(one.reviewScope).toBeTruthy();
    expect(one.reviewScope).toEqual(two.reviewScope);
    expect(two.rules[0]?.https?.effects?.replaceHeaders[0]?.actorJwt?.audiences)
      .toEqual(["dev-agent-substrate-run-v1", "dev-agent-substrate-run-v1/next"]);
    expect((await runtime.plan({ ...second, generation: 2 }, undefined, signal)).reviewScope).not.toEqual(one.reviewScope);
    expect((await runtime.plan({ ...second, trigger: "SESSION_ASK" }, undefined, signal)).reviewScope).toBeUndefined();
  });

  it("selects the independently pinned Claude image and keeps the model binding server-side", async () => {
    const getActorTemplate = vi.fn(async () => undefined);
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const settings = { ...review, model: { provider: "codex-native-oauth" as const }, claude: { image: pin("claude", "d") } };
    const runtime = reviewActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace, settings, "https://gitlab.example.invalid");
    const signal = new AbortController().signal;
    const task = { agent: "claude", payload: { providerResolved: { actual: "custom", gateway: "claude-apikey",
      credentialId: "synthetic-server-credential-id", model: "claude-sonnet-4-6", modelEffort: "medium" } } } as Task;
    await runtime.plan(task, undefined, signal);
    const [template] = createActorTemplate.mock.calls[0]!;
    const coding = template.containers.find(container => container.name === "coding-agent");
    expect(coding?.image).toBe(settings.claude.image);
    expect(coding?.env).toEqual(expect.arrayContaining([
      { name: "CI_AGENT_CLAUDE_GATEWAY_ORIGIN", value: "https://review.example.invalid:8443" },
      { name: "CI_AGENT_CLAUDE_MODEL", value: "claude-sonnet-4-6" },
      { name: "CI_AGENT_CLAUDE_EFFORT", value: "medium" },
    ]));
    expect(coding?.env?.some(item => item.name === "CODEX_API_KEY")).toBe(false);
    expect(JSON.stringify(template)).not.toContain("synthetic-server-credential-id");

    expect(() => reviewActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace,
      { ...settings, claude: { image: review.images.codex } }, "https://gitlab.example.invalid")).toThrow("independent");
  });
});


describe("Substrate Go dependency scan runtime composition", () => {
  const scan = {
    project: review.project, scanOrigin: "https://scan.example.invalid", workerSelector: review.workerSelector,
    resources: review.resources, image: pin("scan", "d"), gitlabReadCredentialUri: review.gitlabCredentialUri,
  };

  it("accepts scan-only opt-in without installing review or model options", async () => {
    expect(parseSubstrateDeploymentConfig({ ...cleanup, dependencyScan: scan })).toEqual({ cleanup, dependencyScan: scan });
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, dependencyScan: { ...scan, model: {} } })).toThrow();
    const getActorTemplate = vi.fn(async () => undefined);
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const control = { getActorTemplate, createActorTemplate };
    const configured = dependencyScanActorPlan(control, cleanup.atespace, scan, "https://gitlab.example.invalid/gitlab");
    expect(configured.repositoryOrigin).toBe("https://gitlab.example.invalid");
    const signal = new AbortController().signal;
    const plan = await configured.plan(undefined, signal);
    expect(plan.rules.map(rule => rule.https?.hostnames)).toEqual([["scan.example.invalid"], ["gitlab.example.invalid"]]);
    expect(createActorTemplate.mock.calls[0]?.[0].containers.map(container => container.name)).toEqual(["go-symbols"]);
    await expect(configured.plan({ templateVersion: "old" }, signal)).rejects.toThrow("different template version");
    expect(createActorTemplate).toHaveBeenCalledTimes(1);
  });

  it("uses a separately pinned image and resources for mixed symbols", async () => {
    const getActorTemplate = vi.fn(async () => undefined);
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const control = { getActorTemplate, createActorTemplate };
    const git = "https://gitlab.example.invalid";
    expect(() => dependencyScanActorPlan(control, cleanup.atespace, scan, git, "mixed")).toThrow("separately pinned image");
    const index = { image: pin("index", "f"), resources: { cpuMillicores: 750, memoryBytes: 4_294_967_296 } };
    const configured = { ...scan, index };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, dependencyScan: configured }).dependencyScan).toEqual(configured);
    await dependencyScanActorPlan(control, cleanup.atespace, configured, git, "mixed").plan(undefined, new AbortController().signal);
    const template = createActorTemplate.mock.calls[0]?.[0];
    expect(template?.resources?.limits).toEqual({ cpuMillicores: "750", memoryBytes: "4294967296" });
    expect(template?.containers[0]).toMatchObject({ image: index.image, name: "index-symbols" });
  });
});

describe("Substrate comparison diff composition", () => {
  it("admits a one-project diff image independently from model-backed reviews and dependency scans", async () => {
    const viewDiff = {
      project: review.project, viewDiffOrigin: "https://views.example.invalid", workerSelector: review.workerSelector,
      resources: review.resources, image: pin("view-diff", "e"), gitlabReadCredentialUri: review.gitlabCredentialUri,
    };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, viewDiff })).toEqual({ cleanup, viewDiff });
    const getActorTemplate = vi.fn(async () => undefined);
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const plan = viewDiffActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace, viewDiff, "https://gitlab.example.invalid");
    await plan.plan(undefined, new AbortController().signal);
    expect(createActorTemplate.mock.calls[0]?.[0].containers.map(container => container.name)).toEqual(["view-diff"]);
  });
});

describe("Substrate mixed hover composition", () => {
  it("requires three distinct pinned specializations and an explicit Vue registry", () => {
    const mixed = { goImage: pin("go", "a"), vueImage: pin("vue", "b"), vueRegistry: "https://packages.example.invalid" };
    const viewHover = { project: review.project, viewHoverOrigin: "https://views.example.invalid", workerSelector: review.workerSelector,
      resources: review.resources, image: pin("type", "c"), gitlabReadCredentialUri: review.gitlabCredentialUri, mixed };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, viewHover }).viewHover).toEqual(viewHover);
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, viewHover: { ...viewHover, language: "go" } })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, viewHover: { ...viewHover,
      mixed: { ...mixed, goImage: pin("no-separate-digest", "c") },
    } })).toThrow();
  });
});
