import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import { parseSubstrateDeploymentConfig, readSubstrateSessionRouter, reviewEgressSettings, type InFlightCodexApproval } from "../apps/server/src/runtime/substrate/review-config.ts";
import { packCheckoutProject, dependencyScanActorPlan, loadSubstrateRuntime, reviewActorPlan, viewDiffActorPlan } from "../apps/server/src/runtime/substrate/review-runtime.ts";
import * as projectTools from "../apps/server/src/runtime/substrate/project-tools.ts";
import { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { ActorRun, ActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { SUBSTRATE_WORKER_WAIT_KEY } from "../apps/server/src/runner-route.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { SubstrateControlError, type SubstrateActor, type SubstrateActorTemplate, type SubstrateActorTemplateSpec,
  type SubstrateControlClient, type SubstrateEgressPolicy } from "../packages/runner/src/substrate/control.ts";

const cleanup = { address: "control.example.invalid:443", atespace: "trial", tokenFile: "/run/secrets/substrate-token" };
const pin = (name: string, hex: string) => `ghcr.io/example/${name}@sha256:${hex.repeat(64)}`;
const agy = { id: "addon-agy" as const, displayName: "Agy", login: ["apikey" as const],
  image: pin("agy", "6"), substrateGeminiImage: pin("agy-review", "7") };
const review = {
  project: { id: 17, pathWithNamespace: "example/trial" },
  reviewOrigin: "https://review.example.invalid:8443",
  workerSelector: { runtime: "gvisor" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 },
  images: { codex: pin("codex", "a"), checkout: pin("checkout", "b"), manager: pin("manager", "c") },
  gitlabCredentialUri: "ate-secret://k8s.io/fixtures/gitlab/read",
  model: { provider: "openai-api-key-fixture" as const, credentialUri: "ate-secret://k8s.io/fixtures/model/key" },
};

async function rolloutFixture() {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const gitlabOrigin = "https://gitlab.example.invalid";
  const options = { ...review, model: { provider: "codex-native-oauth" as const } };
  const initialTask = { id: "rollout-review", trigger: "SLASH_REVIEW", status: "RUNNING", agent: "codex", project: review.project,
    headSha: head, generation: 1, mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
    triggerActor: { gitlabUserId: 7, username: "owner" }, payload: { runnerSubstrateReview: true,
      providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" } } } as Task;
  const resource = { uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" };
  const templates = new Map<string, SubstrateActorTemplate>();
  const getActorTemplate = vi.fn(async (ref: SubstrateActorTemplateSpec["metadata"]) => templates.get(ref.name));
  const createActorTemplate = vi.fn(async (spec: SubstrateActorTemplateSpec) => {
    const template = { ...spec, metadata: { ...spec.metadata, ...resource } };
    templates.set(spec.metadata.name, template);
    return template;
  });
  let row: ActorRun | undefined;
  const reserve = vi.fn<ActorRunStore["reserve"]>(async intent => row ??= { ...intent, revision: 1, progress: { state: "planned" } });
  const store: ActorRunStore = { reserve, get: async () => row, compareAndSet: async (_id, revision, progress) => {
    if (!row || row.revision !== revision) return undefined;
    return row = { ...row, progress, revision: revision + 1 };
  } };
  let actor: SubstrateActor | undefined;
  let policy: SubstrateEgressPolicy | undefined;
  const createActor = vi.fn<SubstrateControlClient["createActor"]>(async spec => actor = {
    ...spec, metadata: { ...spec.metadata, uid: "old-actor-uid", version: "1" },
    status: { state: 4, assignedNode: "" },
  });
  const createActorEgressPolicy = vi.fn<SubstrateControlClient["createActorEgressPolicy"]>(async (ref, rules) => policy = {
    metadata: { atespace: ref.atespace, name: "default", uid: "old-policy-uid", version: "1" }, rules: [...rules],
  });
  const resumeActor = vi.fn<SubstrateControlClient["resumeActor"]>(async () => {
    if (!actor) throw new Error("Fixture Actor must already exist");
    actor = { ...actor, status: { state: 2, assignedNode: "worker-1" } };
    return { actor, resumed: true };
  }).mockRejectedValueOnce(new SubstrateControlError("ResumeActor", 8));
  const control = { getActorTemplate, createActorTemplate, createActor, createActorEgressPolicy, resumeActor,
    getActor: async () => actor, getActorEgressPolicy: async () => policy, deleteActor: vi.fn() };
  const previousRuntime = reviewActorPlan(control, cleanup.atespace, options, gitlabOrigin);
  const signal = new AbortController().signal;
  const previousPlan = await previousRuntime.plan(initialTask, undefined, signal);
  const prior = await new SubstrateActorService(store, control).start({ ...previousPlan, taskId: initialTask.id, runId: initialTask.id, targetSha: head });
  expect(prior).toMatchObject({ capacityWait: true, progress: { state: "starting", actorUid: "old-actor-uid" } });
  const task = { ...initialTask, payload: { ...initialTask.payload as Record<string, unknown>, [SUBSTRATE_WORKER_WAIT_KEY]: initialTask.id } };
  const approval = { image: options.images.codex, templateUid: resource.uid, templateResourceVersion: resource.version,
    expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const nextImage = pin("codex", "d");
  const restarted = { ...options, images: { ...options.images, codex: nextImage } };
  const complete = { status: "completed" as const, targetSha: head, review: { changeSummary: "Reviewed", comments: [] } };
  const stageInput = vi.fn();
  const receipts = { stageInput, stagedInput: async () => ({ targetSha: head, baseSha: base, targetBranch: "main",
    repositoryUrl: `${gitlabOrigin}/${review.project.pathWithNamespace}.git`, prompt: "Fixed input" }),
    result: async () => (await store.get(task.id))?.progress.state === "running" ? complete : undefined };
  const gitlab = { getProject: vi.fn(), getMergeRequest: vi.fn(async () => ({ state: "opened", iid: 17, project_id: review.project.id,
    source_project_id: review.project.id, source_branch: "topic", target_branch: "main", diff_refs: { head_sha: head, base_sha: base } })) };
  const runtime = (configured: InFlightCodexApproval | undefined, read = async () => configured, overrides: Partial<typeof restarted> = {}) =>
    reviewActorPlan(control, cleanup.atespace, { ...restarted, ...overrides, inFlightCodex: configured }, gitlabOrigin, undefined, read);
  const dispatch = (planner: ReturnType<typeof runtime> = runtime(approval), current: Task = task, assertClaim = async () => undefined) =>
    new SubstrateReviewDispatcher({ project: review.project, gitlab, modelProvider: "codex-native-oauth", runs: store,
      actors: new SubstrateActorService(store, control), receipts, ...planner,
    }).dispatch(current, "next-owner", vi.fn(), assertClaim, signal);
  return { task, prior, approval, runtime, dispatch, store, reserve, control, templates, signal, complete, nextImage, stageInput };
}

describe("Substrate review runtime composition", () => {
  it("keeps existing cleanup-only configuration and rejects mixed connection fields", () => {
    expect(parseSubstrateDeploymentConfig(cleanup)).toEqual({ cleanup });
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review })).toEqual({ cleanup, review });
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, insecure: true, review })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, wildcardHost: "*" } })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, model: { ...review.model, provider: "codex-native-oauth" } } })).toThrow();
  });

  it("requires an explicit verified private question image matching the active production role", () => {
    const oauth = { ...review, model: { provider: "codex-native-oauth" as const } };
    const privateQuestion = { codexImage: review.images.codex };
    const parse = (settings: unknown) => parseSubstrateDeploymentConfig({ ...cleanup, review: settings });
    expect(parse(oauth).review?.privateQuestion).toBeUndefined();
    expect(parse({ ...oauth, privateQuestion }).review?.privateQuestion).toEqual(privateQuestion);
    expect(() => parse({ ...review, privateQuestion })).toThrow("OAuth review project");
    expect(() => parse({ ...oauth, privateQuestion, images: { ...review.images, codex: pin("codex", "e") } })).toThrow();
    expect(() => parse({ ...oauth, privateQuestion: { codexImage: "codex:latest" } })).toThrow();
    expect(() => parse({ ...oauth, privateQuestion: { ...privateQuestion, command: "other" } })).toThrow();
  });

  it("opts into a native Session only with a private mTLS router and the configured OAuth review project", () => {
    const oauth = { ...review, model: { provider: "codex-native-oauth" as const } };
    const session = {
      routerOrigin: "https://router.example.invalid", routerCaFile: "/run/secrets/router-ca.pem",
      routerCertFile: "/run/secrets/router-client.pem", routerKeyFile: "/run/secrets/router-key.pem",
      capabilityKeyFile: "/run/secrets/session-key", images: { session: pin("session", "d"), checkout: pin("checkout", "b") },
    };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session }).session).toEqual(session);
    const plannotator = { image: pin("dev-agent-substrate-plannotator", "e") };
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: { ...oauth, plannotator }, session }).review?.plannotator)
      .toEqual(plannotator);
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...oauth, plannotator } })).toThrow("Session router");
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...oauth, plannotator: { image: pin("wrong", "e") } }, session })).toThrow();
    const turnSelection = { sessionImage: session.images.session };
    const checked = { ...oauth, privateQuestion: { codexImage: oauth.images.codex } };
    const parseSelection = (selection: unknown, review = checked) =>
      parseSubstrateDeploymentConfig({ ...cleanup, review, session: { ...session, turnSelection: selection } });
    expect(parseSelection(turnSelection).session?.turnSelection).toEqual(turnSelection);
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session: { ...session, turnSelection } }))
      .toThrow("verified active Session");
    expect(() => parseSelection({ sessionImage: pin("session", "e") })).toThrow();
    expect(() => parseSelection({ sessionImage: pin("other", "d") })).toThrow();
    expect(() => parseSelection({ ...turnSelection, enabled: true })).toThrow();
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

  it("requires distinct deployment identities and dedicated GitLab read references for secondary reviews", () => {
    const primary = { ...review, model: { provider: "codex-native-oauth" } };
    const second = { ...primary, project: { id: 18, pathWithNamespace: "example/two" },
      gitlabCredentialUri: "ate-secret://k8s.io/fixtures/second/read" };
    const parse = (route: object) => parseSubstrateDeploymentConfig({ ...cleanup, review: primary, additionalReviews: [route] });
    expect(parse(second).additionalReviews).toEqual([second]);
    const playwright = { image: pin("playwright", "a"), codexImage: pin("codex-playwright", "f"),
      previewOrigin: "http://127.0.0.1:4173" };
    expect(parse({ ...second, playwright }).additionalReviews?.[0]?.playwright).toEqual(playwright);
    expect(() => parse({ ...second, playwright: { ...playwright, preparedVueStore: true } })).toThrow();
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review: primary })).not.toHaveProperty("additionalReviews");
    for (const invalid of [
      { project: { ...second.project, id: primary.project.id } },
      { project: { ...second.project, pathWithNamespace: primary.project.pathWithNamespace.toUpperCase() } },
      { gitlabCredentialUri: primary.gitlabCredentialUri }, { model: review.model }, { allowIssuePlan: true },
      { reviewOrigin: "https://elsewhere.example.invalid" }, { allowUpdatedReview: true },
    ]) expect(() => parse({ ...second, ...invalid })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, additionalReviews: [second] })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review, additionalReviews: [second] })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: primary, additionalReviews: [second, second] })).toThrow();
  });

  it("isolates the configured draft from ordinary secondary reviews and direct writes", async () => {
    const oauth = { ...review, model: { provider: "codex-native-oauth" as const } };
    const primary = { ...oauth, allowMrFixPlan: true, approvedMrImplementation: { images: review.images } };
    const project = { id: 18, pathWithNamespace: "example/scoped" };
    const scope = { project, mergeRequestIid: 17, sourceBranch: "test/fixture", headSha: "a".repeat(40), gitlabUserId: 7 };
    const parse = (scopedMrImplementation: unknown, settings: object = primary) =>
      parseSubstrateDeploymentConfig({ ...cleanup, review: settings, scopedMrImplementation });
    expect(parse(undefined)).not.toHaveProperty("scopedMrImplementation");
    expect(() => parse(scope, oauth)).toThrow();
    for (const invalid of [
      { project: { ...project, id: primary.project.id } }, { project: { ...project, pathWithNamespace: "EXAMPLE/TRIAL" } },
      { sourceBranch: "" }, { mergeRequestIid: 0 }, { gitlabUserId: undefined }, { headSha: "HEAD" },
      { gitlabCredentialUri: review.gitlabCredentialUri }, { allowIssuePlan: true },
    ]) expect(() => parse({ ...scope, ...invalid })).toThrow();
    const secondary = { ...oauth, project, checkoutSource: "review-pack-v1", gitlabCredentialUri: undefined };
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: primary,
      additionalReviews: [secondary], scopedMrImplementation: scope })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: primary,
      additionalReviews: [{ ...secondary, approvedMrImplementation: primary.approvedMrImplementation }] })).toThrow();

    const root = await mkdtemp(join(tmpdir(), "scoped-mr-"));
    const configFile = join(root, "runtime.json");
    try {
      await writeFile(configFile, JSON.stringify({ ...cleanup, review: primary, scopedMrImplementation: scope }));
      const runtime = await loadSubstrateRuntime({ configFile, gitlabBaseUrl: "https://gitlab.example.invalid",
        issuer: "https://issuer.example.invalid", db: {} as Parameters<typeof loadSubstrateRuntime>[0]["db"],
        gitlab: { getProject: vi.fn(), getMergeRequest: vi.fn(), getBranchHeadSha: vi.fn() }, onCleanupError: vi.fn() });
      try {
        const dispatcher = runtime.dispatcher!;
        const user = { gitlabUserId: scope.gitlabUserId, username: "owner" };
        const mr = { iid: scope.mergeRequestIid, sourceBranch: scope.sourceBranch, targetBranch: "main" };
        const plan = { trigger: "MR_FIX_PLAN", project, agent: "codex", mergeRequest: mr, generation: 1,
          headSha: scope.headSha, triggerActor: user, payload: {} } as Task;
        const approved = { ...plan, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" as const, approvalActor: user };
        const scoped = dispatcher.forTask(plan);
        expect(scoped).not.toBe(dispatcher);
        expect(scoped.supports(plan)).toBe(true);
        expect(dispatcher.forTask(approved)).toBe(scoped);
        expect(scoped.supports(approved)).toBe(true);
        expect(dispatcher.supports({ ...approved, project: primary.project })).toBe(true);
        expect(runtime.additionalGatewayProjects).toEqual([]);
        expect(runtime.reviewOriginForProject(project.id)).toBeUndefined();
        expect(runtime.checkoutProjects).toMatchObject([{ ...project, scopedMrImplementation: scope }]);
        for (const input of [
          { ...plan, triggerActor: { ...user, gitlabUserId: 8 } }, { ...approved, approvalActor: undefined },
          { ...approved, approvalActor: { ...user, gitlabUserId: 8 } }, { ...approved, headSha: "b".repeat(40) },
          { ...approved, mergeRequest: { ...mr, sourceBranch: "other" } },
          { ...approved, mergeRequest: { ...mr, sourceProject: { ...project, id: 19 } } },
        ]) {
          expect(dispatcher.forTask(input)).toBe(scoped);
          expect(scoped.requiresPlan(input) || scoped.requiresApprovedMrImplementation(input)).toBe(true);
          expect(scoped.supports(input)).toBe(false);
        }
        for (const input of [
          { ...approved, mergeRequest: { ...mr, iid: 19 } }, { ...approved, project: { ...project, id: 19 } },
          { ...approved, project: { ...project, pathWithNamespace: "example/other" } },
          ...(["SLASH_FIX", "SLASH_BATCH", "SLASH_REVIEW", "CI_COMMITS", "ISSUE_PLAN_APPROVED_IMPLEMENTATION"] as const)
            .map(trigger => ({ ...approved, trigger })),
        ]) {
          expect(dispatcher.forTask(input)).toBe(dispatcher);
          expect(dispatcher.supports(input)).toBe(false);
          expect(scoped.supports(input)).toBe(false);
        }
      } finally { await runtime.close(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("uses a private project tool router independently of Sessions and prefers it when both are configured", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ci-agent-tool-router-"));
    const configFile = join(directory, "runtime.json");
    const router = {
      routerOrigin: "https://tools.example.invalid", routerCaFile: join(directory, "ca"),
      routerCertFile: join(directory, "cert"), routerKeyFile: join(directory, "key"),
    };
    const session = {
      ...router, routerOrigin: "https://session.example.invalid", capabilityKeyFile: join(directory, "capability"),
      images: { session: pin("session", "d"), checkout: pin("checkout", "b") },
    };
    const settings = { ...cleanup, review: { ...review, model: { provider: "codex-native-oauth" } } };
    const load = async (options: object) => {
      await writeFile(configFile, JSON.stringify({ ...settings, ...options }));
      return loadSubstrateRuntime({
        configFile, gitlabBaseUrl: "https://gitlab.example.invalid", issuer: "https://issuer.example.invalid",
        db: {} as Parameters<typeof loadSubstrateRuntime>[0]["db"], store: new InMemoryStore(), onCleanupError: vi.fn(),
        gitlab: { getProject: vi.fn(), getMergeRequest: vi.fn(), getBranchHeadSha: vi.fn() },
      });
    };
    const backend = vi.spyOn(projectTools, "createSubstrateProjectTools");
    try {
      for (const bad of [{ ...router, routerOrigin: "http://tools.example.invalid" }, { ...router, routerKeyFile: "relative" }, session]) {
        expect(() => parseSubstrateDeploymentConfig({ ...settings, projectToolRouter: bad })).toThrow();
      }
      await expect(load({ projectToolRouter: router })).rejects.toThrow("router credentials could not be loaded");
      await Promise.all([writeFile(router.routerCaFile, "ca"), writeFile(router.routerCertFile, "cert"), writeFile(router.routerKeyFile, "key")]);
      const standalone = await load({ projectToolRouter: router });
      try {
        expect(standalone.interactive).toBeUndefined();
        expect(standalone.testEgressReservedHosts).toContain("tools.example.invalid");
        expect(standalone.projectToolBackend(99)).toBeUndefined();
        expect(standalone.projectToolBackend(review.project.id)).toBeDefined();
        const options = backend.mock.calls.at(-1)![0];
        expect(options.helperImage).toBe(review.images.codex);
        await writeFile(router.routerCertFile, "rotated");
        const endpoint = await options.readEndpoint();
        expect(endpoint.origin).toBe(router.routerOrigin);
        expect(endpoint.tls.cert.toString()).toBe("rotated");
      } finally { await standalone.close(); }
      await writeFile(session.capabilityKeyFile, Buffer.alloc(32, 1));
      for (const projectToolRouter of [router, undefined]) {
        const runtime = await load({ projectToolRouter, session });
        try {
          expect(runtime.interactive).toBeDefined();
          expect(runtime.projectToolBackend(review.project.id)).toBeDefined();
          expect((await backend.mock.calls.at(-1)![0].readEndpoint()).origin)
            .toBe(projectToolRouter?.routerOrigin ?? session.routerOrigin);
        } finally { await runtime.close(); }
      }
    } finally {
      backend.mockRestore();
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
    const load = async (settings: object, codingAgentAddons?: typeof agy[]) => {
      await writeFile(configFile, JSON.stringify(settings));
      return loadSubstrateRuntime({ ...input, codingAgentAddons });
    };
    try {
      const disabled = await load({ ...cleanup, authority: "control.remote.invalid", review: oauth });
      try {
        expect(disabled.testEgressReservedHosts).toEqual(expect.arrayContaining(["control.example.invalid", "control.remote.invalid"]));
        expect(disabled.interactive).toBeUndefined();
        expect(disabled.projectToolBackend(review.project.id)).toBeUndefined();
        expect(disabled.planActors).toBeUndefined();
        expect(disabled.reviewIndexReceipts).toBeDefined();
      } finally { await disabled.close(); }
      await Promise.all([writeFile(ca, "synthetic-ca"), writeFile(cert, "synthetic-cert"),
        writeFile(key, "synthetic-key"), writeFile(secret, Buffer.alloc(32, 1))]);
      const secondary = { ...oauth, project: { id: 18, pathWithNamespace: "example/two" },
        playwright: { image: pin("playwright", "0"), codexImage: pin("codex-playwright", "f"),
          previewOrigin: "http://127.0.0.1:4173" },
        gitlabCredentialUri: "ate-secret://k8s.io/fixtures/second/read" };
      const sessionImages = { session: pin("session", "d"), checkout: pin("pack-checkout", "9") };
      const route = { ...secondary, checkoutSource: "review-pack-v1", gitlabCredentialUri: undefined,
        indexImage: undefined, sessionImages };
      expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth,
        additionalReviews: [route] })).toThrow("Secondary Sessions require");
      expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session,
        additionalReviews: [{ ...secondary, sessionImages }] })).toThrow("Secondary Sessions require");
      expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session,
        additionalReviews: [{ ...route, sessionImages: { ...sessionImages, checkout: sessionImages.session } }] })).toThrow();
      expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: oauth, session,
        additionalReviews: [{ ...route, largeReviewScratch: "/private/ci-agent-review-packs" }] })).toThrow("without largeReviewScratch");
      const withoutUpdates = { ...route, project: { id: 20, pathWithNamespace: "example/other" }, allowUpdatedReview: false };
      const enabled = await load({ ...cleanup, review: oauth, session, additionalReviews: [route, withoutUpdates] });
      try {
        const sessionRuntime = enabled.interactive!.sessions;
        expect(enabled.interactive?.packLease).toBeTypeOf("function");
        expect(sessionRuntime.acceptsProject(18)).toBe(true);
        expect(sessionRuntime.acceptsProject(19)).toBe(false);
        expect(sessionRuntime.acceptsProject(17, "ask")).toBe(true);
        expect(sessionRuntime.acceptsProject(18, "ask")).toBe(false);
        const task = { project: secondary.project, agent: "codex", trigger: "MR_UPDATED_REVIEW" } as Task;
        expect(sessionRuntime.acceptsTask(task)).toBe(true);
        expect(sessionRuntime.acceptsTask({ ...task, project: withoutUpdates.project })).toBe(false);
        expect(sessionRuntime.acceptsTask({ ...task, project: withoutUpdates.project, trigger: "SLASH_REVIEW" })).toBe(true);
        expect(sessionRuntime.acceptsTask({ ...task, project: { ...task.project, pathWithNamespace: "example/trial" } })).toBe(false);
        expect(sessionRuntime.acceptsTask({ ...task, trigger: "MR_FIX_PLAN" })).toBe(false);
        expect(sessionRuntime.acceptsTask({ ...task, privateReviewQuestion: true })).toBe(false);
      } finally { await enabled.close(); }
      const pack = await load({ ...cleanup, review: oauth, session, additionalReviews: [{
        ...secondary, checkoutSource: "review-pack-v1", gitlabCredentialUri: undefined, indexImage: undefined,
      }] }, [agy]);
      try {
        const task = { agent: "codex", trigger: "MR_UPDATED_REVIEW", project: secondary.project,
          mergeRequest: { iid: 1 }, headSha: "a".repeat(40), payload: {} } as Task;
        expect(pack.interactive?.packLease).toBeUndefined();
        expect(pack.interactive!.sessions.acceptsProject(secondary.project.id)).toBe(false);
        const child = pack.dispatcher!.forTask(task);
        expect(child.supports(task)).toBe(true);
        expect(child.fullUpdateOnly).toBe(true);
        expect(child.buildCodeIndexes).toBeUndefined();
        const google = { ...task, agent: agy.id, trigger: "SLASH_REVIEW" as const };
        expect(pack.claudeGatewayProject).toEqual(oauth.project);
        expect(pack.dispatcher!.forTask(google)).toBe(child);
        expect(child.supports(google)).toBe(true);
        expect(child.modelProviderFor(google)).toBe("gemini-apikey");
        expect(child.supports({ ...google, agent: "claude" })).toBe(false);
        expect(pack.dispatcher!.fullUpdateOnly).toBe(false);
        expect(pack.dispatcher!.buildCodeIndexes).toBeDefined();
      } finally { await pack.close(); }
      const configured = await load({ ...cleanup, review: oauth, session, additionalReviews: [secondary] });
      try {
        expect(configured.reviewIndexReceipts).toBeDefined();
        const primary = configured.dispatcher!;
        const task = { agent: "codex", project: secondary.project, mergeRequest: { iid: 1 }, headSha: "a".repeat(40),
          trigger: "SLASH_REVIEW", payload: {} } as Task;
        const child = primary.forTask(task);
        expect(configured.previewReviews).toEqual([secondary.project]);
        const visible = { ...task, payload: { substrateVisualVerification: "enabled" } };
        expect(primary.previewOriginFor?.(visible)).toBeUndefined();
        expect(child.previewOriginFor?.(visible)).toBe(secondary.playwright.previewOrigin);
        expect(child).not.toBe(primary);
        expect(child.buildCodeIndexes).not.toBe(primary.buildCodeIndexes);
        expect(configured.additionalGatewayProjects).toEqual([{ ...secondary.project, allowUpdatedReview: true }]);
        expect(primary.supports(task)).toBe(false);
        for (const trigger of ["SLASH_REVIEW", "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW"] as const) {
          const input = { ...task, trigger };
          expect(primary.forTask(input)).toBe(child);
          expect(child.supports(input)).toBe(true);
        }
        for (const excluded of [
          { ...task, project: { ...task.project, id: review.project.id } },
          { ...task, project: { ...task.project, pathWithNamespace: "example/other" } },
          { ...task, agent: "claude" as const }, { ...task, trigger: "ISSUE_ASSIGNED_PLAN" as const },
          { ...task, trigger: "SESSION_ASK" as const },
        ]) expect(primary.forTask(excluded).supports(excluded)).toBe(false);
        expect(primary.forTask({ ...task, project: { ...task.project, ...review.project } })).toBe(primary);
        expect(configured.interactive?.sessions.acceptsProject(review.project.id)).toBe(true);
        expect(configured.interactive?.sessions.acceptsProject(review.project.id + 1)).toBe(false);
        configured.interactive?.register(app);
        expect((await app.inject({ method: "POST", url: "/internal/substrate/session/bootstrap" })).statusCode).toBe(401);
        expect((await app.inject({ url: "/internal/substrate/session/checkout" })).statusCode).toBe(401);
      } finally { await configured.close(); }
      const editors = await load({ ...cleanup, review: { ...oauth,
        plannotator: { image: pin("dev-agent-substrate-plannotator", "f") } }, session });
      try {
        expect(editors.planActors?.project).toEqual(review.project);
        expect(await editors.planActors?.get({ projectId: review.project.id, gitlabUserId: 13,
          artifactId: "bf188bf6-d682-4c19-9400-0e917053a683", planHash: "0".repeat(64) })).toBeUndefined();
      } finally { await editors.close(); }
      const verified = { ...oauth, privateQuestion: { codexImage: oauth.images.codex } };
      const proof = { ...session, turnSelection: { sessionImage: session.images.session } };
      for (const settings of [session, proof]) {
        const runtime = await load({ ...cleanup, review: verified, session: settings });
        try {
          expect(runtime.privateQuestion).toBeDefined();
          expect(runtime.interactive?.sessions.acceptsProject(review.project.id)).toBe(true);
          expect(runtime).not.toHaveProperty("liveAnswers");
        } finally { await runtime.close(); }
      }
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
    expect(rules.filter(rule => rule.https).map(rule => [rule.https?.hostnames, rule.https?.ports?.numbers])).toEqual([
      [["review.example.invalid"], [8443]], [["gitlab.example.invalid"], [443]], [["api.openai.com"], [443]],
    ]);
    expect(rules.filter(rule => rule.tlsPassthrough)).toEqual([{
      tlsPassthrough: { hostnames: ["registry.npmjs.org", "registry.npmmirror.com", "cdn.npmmirror.com"], ports: { numbers: [443] } },
    }]);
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

  it("applies the Substrate v1.1 credential URI limits before attaching egress", () => {
    const parse = (gitlabCredentialUri: string) => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, gitlabCredentialUri } });
    const max = "ate-secret://k8s.io/fixtures/.gitlab/key".padEnd(1024, "x");
    expect(parse(max).review?.gitlabCredentialUri).toBe(max);
    for (const uri of [max + "x", "ate-secret://k8s.io/./key", "ate-secret://k8s.io/fixtures/../key",
      "ATE-SECRET://k8s.io/fixtures/key", review.gitlabCredentialUri + "?", review.gitlabCredentialUri + "#"]) {
      expect(() => parse(uri)).toThrow();
    }
  });

  it("admits only intake-bound pack checkout templates with no GitLab egress", async () => {
    const primary = { ...review, model: { provider: "codex-native-oauth" as const } };
    const secondary = { ...primary, project: { id: 19, pathWithNamespace: "example/another" },
      checkoutSource: "review-pack-v1", gitlabCredentialUri: undefined,
      skillCheckoutImage: pin("checkout", "d"),
      playwright: { image: pin("browser", "e"), codexImage: pin("browser-agent", "f"), previewOrigin: "http://127.0.0.1:4173" } };
    const parse = (extra: object) => parseSubstrateDeploymentConfig({ ...cleanup, review: primary,
      additionalReviews: [{ ...secondary, ...extra }] }).additionalReviews![0]!;
    for (const bad of [{ gitlabCredentialUri: primary.gitlabCredentialUri }, { checkoutSource: undefined },
      { indexImage: pin("index", "8"), allowUpdatedReview: true },
      { playwright: { ...secondary.playwright, previewOrigin: "https://other.invalid" } }]) {
      expect(() => parse(bad)).toThrow();
    }
    for (const bad of [{ largeReviewScratch: "relative" }, { largeReviewScratch: "/" }, { largeReviewScratch: "/private" },
      { checkoutSource: undefined, gitlabCredentialUri: primary.gitlabCredentialUri, largeReviewScratch: "/private/ci-agent-review-packs" }]) {
      expect(() => parse(bad)).toThrow();
    }
    const row = parse({ resources: {} });
    const large = parse({ largeReviewScratch: "/private/ci-agent-review-packs" });
    const control = { getActorTemplate: vi.fn(async () => undefined),
      createActorTemplate: vi.fn(async (template: SubstrateActorTemplateSpec) => ({
        ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
      })) };
    const runtime = reviewActorPlan(control, cleanup.atespace, row, "https://gitlab.example.invalid");
    for (const substrateVisualVerification of ["off", "enabled"]) {
      const task = { agent: "codex", trigger: "MR_ASSIGNED_REVIEW", project: row.project,
        payload: { substrateVisualVerification, providerResolved: {
          actual: "custom", gateway: "codex-native-oauth", credentialId: "synthetic", model: "fixture",
        } } } as Task;
      const signal = new AbortController().signal;
      const plan = await runtime.plan(task, undefined, signal);
      expect(await packCheckoutProject(cleanup.atespace, row, control)?.matchesTemplate(task, plan.templateVersion, signal)).toBe(true);
      const created = control.createActorTemplate.mock.calls.at(-1)![0];
      expect(created.containers.find(c => c.name === "gitlab-checkout")).toMatchObject({
        image: row.skillCheckoutImage, command: ["node", "/opt/review/checkout.mjs"], args: ["--checkout-pack-v1"],
      });
      expect(plan.rules).toHaveLength(1);
      expect(plan.rules[0]).toMatchObject({ https: { hostnames: ["review.example.invalid"] } });
      expect(JSON.stringify(plan.rules)).not.toContain("credentialUri");
      let capacity = { cpuMillicores: null as number | null, memoryBytes: 2 * 1024 ** 3 };
      const readCapacity = vi.fn(async () => capacity);
      const largePlan = await reviewActorPlan(control, cleanup.atespace, large, "https://gitlab.example.invalid",
        undefined, undefined, undefined, undefined, undefined, readCapacity)
        .plan(task, undefined, new AbortController().signal);
      expect(largePlan.templateVersion).not.toBe(plan.templateVersion);
      capacity = { cpuMillicores: 900, memoryBytes: 1024 ** 3 };
      const pinned = await control.createActorTemplate.mock.results.at(-1)!.value;
      const getActorTemplate = vi.fn(async () => pinned);
      const checkout = packCheckoutProject(cleanup.atespace, large, { getActorTemplate })!;
      expect(await checkout.matchesTemplate(task, largePlan.templateVersion, signal)).toBe(true);
      expect(getActorTemplate).toHaveBeenCalledWith(largePlan.actorTemplate, signal);
      expect(readCapacity).toHaveBeenCalledTimes(1);
      expect(await packCheckoutProject(cleanup.atespace, large, control)?.matchesTemplate(task, largePlan.templateVersion, signal)).toBe(false);
      expect(await packCheckoutProject(cleanup.atespace, row, { getActorTemplate })?.matchesTemplate(task, largePlan.templateVersion, signal)).toBe(false);
      const configured = control.createActorTemplate.mock.calls.at(-1)![0];
      expect(configured.containers.find(c => c.name === "gitlab-checkout")?.args)
        .toEqual(["--checkout-pack-v1", "--large-review"]);
      expect(JSON.stringify(configured)).not.toContain("/private");
    }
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
    const task = { agent: "codex", trigger: "MR_ASSIGNED_REVIEW", project: review.project,
      payload: { substrateVisualVerification: "enabled" } } as Task;
    expect(previewOriginFor({ ...task, project: { ...review.project, id: 18 } })).toBeUndefined();
    expect(usesPlaywright({ ...task, payload: {} })).toBe(false);
    for (const value of ["off", "unmatched", "unavailable", "settings-error"]) {
      const ordinary = { ...task, payload: { substrateVisualVerification: value } };
      expect(usesPlaywright(ordinary)).toBe(false);
      expect(previewOriginFor(ordinary)).toBeUndefined();
    }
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

  it("enables the exact loopback browser for approved Issues independently of MR reviews", async () => {
    const images = { ...review.images, codex: pin("approved-codex", "1"), manager: pin("approved-manager", "2") };
    const playwright = { image: pin("dev-agent-substrate-playwright", "d"), codexImage: pin("dev-agent-substrate-codex-playwright", "e"),
      managerImage: pin("dev-agent-substrate-manager", "f"), previewOrigin: "http://127.0.0.1:4173" };
    const approvedIssueImplementation = { images, playwright };
    const settings = { ...review, approvedIssueImplementation, model: { provider: "codex-native-oauth" } };
    const parsed = parseSubstrateDeploymentConfig({ ...cleanup, review: settings }).review!;
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const control = { getActorTemplate: vi.fn(async () => undefined), createActorTemplate };
    const gitlab = "https://gitlab.example.invalid";
    const runtime = reviewActorPlan(control, cleanup.atespace, parsed, gitlab);
    const task = { agent: "codex", trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", project: review.project,
      payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture", model: "fixture-model" } },
    } as Task;
    expect(runtime.usesPlaywright(task)).toBe(true);
    expect(runtime.previewOriginFor(task)).toBe(playwright.previewOrigin);
    expect(runtime.usesPlaywright({ ...task, trigger: "MR_ASSIGNED_REVIEW" })).toBe(false);
    expect(runtime.usesPlaywright({ ...task, trigger: "ISSUE_PLANNED_IMPLEMENTATION" })).toBe(false);
    expect(runtime.usesPlaywright({ ...task, project: { ...task.project, pathWithNamespace: "another/project" } })).toBe(false);
    expect(runtime.usesPlaywright({ ...task, project: { ...task.project, id: 123 } })).toBe(false);
    expect(runtime.usesPlaywright({ ...task, agent: "claude" })).toBe(false);
    const signal = new AbortController().signal;
    const plan = await runtime.plan(task, undefined, signal);
    expect(plan.rules).toEqual(reviewEgressSettings(parsed, gitlab).rules);
    expect(plan.reviewScope).toBeUndefined();
    const direct = { ...task, trigger: "ISSUE_PLANNED_IMPLEMENTATION" as const };
    const directPlan = await runtime.plan(direct, undefined, signal);
    const enabled = { ...direct, payload: { ...(task.payload as object), substrateVisualVerification: "enabled",
      substrateVisualVerificationTrigger: "issueLabels" } };
    expect(runtime.usesPlaywright(enabled)).toBe(false);
    const directManagerImage = pin("dev-agent-substrate-manager", "7");
    const scoped = reviewActorPlan(control, cleanup.atespace, { ...parsed,
      approvedIssueImplementation: { images, playwright: { ...playwright, directManagerImage, previewOrigin: "http://127.0.0.1:4173" } },
    }, gitlab);
    expect(scoped.usesPlaywright(direct)).toBe(false);
    expect(scoped.usesPlaywright({ ...enabled, project: { ...review.project, id: 123 } })).toBe(false);
    expect(scoped.usesPlaywright(enabled)).toBe(true);
    await scoped.plan(enabled, undefined, signal);
    expect(createActorTemplate.mock.calls.at(-1)![0].containers.map(item => item.image))
      .toEqual([playwright.codexImage, images.checkout, directManagerImage, playwright.image]);
    const ordinary = reviewActorPlan(control, cleanup.atespace, { ...parsed, approvedIssueImplementation: { images } }, gitlab);
    expect(ordinary.usesPlaywright(task)).toBe(false);
    expect(directPlan).toEqual(await ordinary.plan(direct, undefined, signal));
    expect(createActorTemplate.mock.calls.slice(0, 2).map(([spec]) => spec.containers.map(container => container.image))).toEqual([
      [playwright.codexImage, images.checkout, playwright.managerImage, playwright.image],
      [images.codex, images.checkout, images.manager],
    ]);
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...settings, approvedIssueImplementation: {
      images, playwright: { ...playwright, previewOrigin: "https://externally-visible.invalid" },
    } } })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...settings, approvedIssueImplementation: {
      images, playwright: { ...playwright, codexImage: review.images.codex },
    } } })).toThrow("requires verified browser and Manager images");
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
    await expect(runtime.plan(undefined, { templateVersion: "old" } as ActorRun, signal)).rejects.toThrow("different template version");
  });

  it("resumes the original capacity-waiting Actor after an approved Codex rollout and selects the new digest for fresh work", async () => {
    const f = await rolloutFixture();
    await expect(f.dispatch()).resolves.toEqual(f.complete);
    expect(await f.store.get(f.task.id)).toMatchObject({ actor: f.prior.actor, templateVersion: f.prior.templateVersion,
      progress: { state: "running", actorUid: f.prior.progress.actorUid, policyUid: f.prior.progress.policyUid } });
    expect(f.control.resumeActor.mock.calls.map(([ref]) => ref)).toEqual([f.prior.actor, f.prior.actor]);
    expect(f.control.createActor).toHaveBeenCalledOnce();
    expect(f.control.createActorEgressPolicy).toHaveBeenCalledOnce();
    expect(f.reserve).toHaveBeenCalledOnce();
    expect(f.stageInput).not.toHaveBeenCalled();
    expect(f.control.createActorTemplate).toHaveBeenCalledOnce();
    const next = await f.runtime(f.approval).plan({ ...f.task, id: "new-review", status: "PENDING" }, undefined, f.signal);
    expect(next.templateVersion).not.toBe(f.prior.templateVersion);
    expect(f.templates.get(next.actorTemplate.name)?.containers[0]?.image).toBe(f.nextImage);
  });

  it.each(["missing approval", "expired", "revoked", "wrong UID", "wrong version", "changed egress", "missing capacity evidence"])(
    "does not resume or allocate an Actor when rollout recovery has %s", async reason => {
      const f = await rolloutFixture();
      const approved = f.approval;
      const selected = reason === "missing approval" ? undefined : reason === "expired"
        ? { ...approved, expiresAt: "2026-01-01T00:00:00.000Z" } : approved;
      const template = f.templates.get(f.prior.actorTemplate.name)!;
      if (reason === "wrong UID") template.metadata.uid = "10977bd2-137e-454b-aee5-7d3d74853bf7";
      if (reason === "wrong version") template.metadata.version = "2";
      const current = reason === "missing capacity evidence" ? { ...f.task, payload: { ...f.task.payload, [SUBSTRATE_WORKER_WAIT_KEY]: null } } : f.task;
      const overrides = reason === "changed egress" ? { gitlabCredentialUri: "ate-secret://k8s.io/fixtures/other/read" } : {};
      const read = async () => reason === "revoked" ? undefined : selected;
      await expect(f.dispatch(f.runtime(selected, read, overrides), current)).rejects.toThrow(/different template version|original Actor reservation/);
      expect(f.control.resumeActor).toHaveBeenCalledOnce();
      expect(f.control.createActor).toHaveBeenCalledOnce();
      expect(f.control.createActorTemplate).toHaveBeenCalledOnce();
      expect(f.control.createActorEgressPolicy).toHaveBeenCalledOnce();
      expect(f.reserve).toHaveBeenCalledOnce();
    });

  it("revokes a cached continuation while the original Actor is still waiting for Worker capacity", async () => {
    const f = await rolloutFixture();
    f.control.resumeActor.mockRejectedValueOnce(new SubstrateControlError("ResumeActor", 8));
    let checks = 0;
    const read = async () => ++checks <= 2 ? f.approval : undefined;
    await expect(f.dispatch(f.runtime(f.approval, read))).rejects.toThrow("different template version");
    expect(f.control.resumeActor).toHaveBeenCalledTimes(2);
    expect(await f.store.get(f.task.id)).toMatchObject({ progress: { state: "starting", actorUid: f.prior.progress.actorUid } });
    expect(f.control.createActorTemplate).toHaveBeenCalledOnce();
    expect(f.reserve).toHaveBeenCalledOnce();
  });

  it("requires the live claim after checking the prior template at Resume time", async () => {
    const f = await rolloutFixture();
    let checks = 0;
    const assertClaim = async () => {
      if (++checks === 4) throw new Error("Task claim cancelled");
      return undefined;
    };
    await expect(f.dispatch(f.runtime(f.approval), f.task, assertClaim)).rejects.toThrow("Task claim cancelled");
    expect(f.control.resumeActor).toHaveBeenCalledOnce();
    expect(f.control.createActor).toHaveBeenCalledOnce();
    expect(f.reserve).toHaveBeenCalledOnce();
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
    expect(plan.rules.filter(rule => rule.https).map(rule => rule.https?.hostnames)).toEqual([["review.example.invalid"], ["gitlab.example.invalid"]]);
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

  it.each([
    ["claude", "claude-apikey", "claude-sonnet-4-6", pin("claude", "d")],
    ["addon-ink", "claude-apikey", "claude-sonnet-4-6", pin("ink-review", "f")],
    ["addon-agy", "gemini-apikey", "gemini-3.8-flash", agy.substrateGeminiImage],
    ["addon-agy", "agy-native-oauth", "agy-default", agy.substrateGeminiImage],
  ] as const)("pins the %s actor image for %s and keeps secrets out of the template", async (agent, gateway, model, image) => {
    const getActorTemplate = vi.fn(async () => undefined);
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => ({
      ...template, metadata: { ...template.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const settings = { ...review, model: { provider: "codex-native-oauth" as const }, claude: { image: pin("claude", "d") },
      codingAgentAddons: [{ id: "addon-ink" as const, displayName: "Ink", login: ["apikey" as const],
        image: pin("ink", "e"), substrateAnthropicImage: pin("ink-review", "f") },
        { ...agy, login: ["apikey" as const, "interactive" as const] }] };
    const runtime = reviewActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace, settings, "https://gitlab.example.invalid");
    const signal = new AbortController().signal;
    const providerResolved = { actual: "custom", gateway, credentialId: "synthetic-server-credential-id", model, modelEffort: "medium" };
    const task = { agent, payload: { providerResolved } } as Task;
    const wrong = { ...task, payload: { providerResolved: { ...providerResolved,
      gateway: agent === "addon-agy" ? "claude-apikey" : "gemini-apikey" } } };
    await expect(runtime.plan(wrong, undefined, signal)).rejects.toThrow("API key model binding");
    await runtime.plan(task, undefined, signal);
    const [template] = createActorTemplate.mock.calls[0]!;
    const coding = template.containers.find(container => container.name === "coding-agent");
    expect(coding?.image).toBe(image);
    expect(coding?.env).toEqual(expect.arrayContaining([
      { name: "CI_AGENT_CLAUDE_GATEWAY_ORIGIN", value: "https://review.example.invalid:8443" },
      { name: "CI_AGENT_CLAUDE_MODEL", value: model },
      { name: "CI_AGENT_CLAUDE_EFFORT", value: "medium" },
    ]));
    expect(coding?.env?.some(item => item.name === "CODEX_API_KEY")).toBe(false);
    expect(coding?.env?.some(item => item.name === "CI_AGENT_AGY_OAUTH" && item.value === "1")).toBe(gateway === "agy-native-oauth");
    expect(coding?.env?.some(item => item.name === "DEV_AGENT_AGY_ISSUE_PLAN")).toBe(false);
    expect(JSON.stringify(template)).not.toContain("synthetic-server-credential-id");

    if (agent === "addon-agy") {
      const issue: Task = { ...task, trigger: "ISSUE_ASSIGNED_PLAN", command: { kind: "issue-plan", agent },
        project: review.project, issue: { iid: 9, title: "Add export" }, payload: { providerResolved, providerRequest: { agent } } };
      if (gateway === "agy-native-oauth") {
        await runtime.plan(issue, undefined, signal);
        const [plan] = createActorTemplate.mock.calls.at(-1)!;
        expect(plan.metadata.name).not.toEqual(template.metadata.name);
        expect(plan.containers.filter(row => row.env?.some(item => item.name === "DEV_AGENT_AGY_ISSUE_PLAN" && item.value === "1"))
          .map(row => row.name)).toEqual(["coding-agent"]);
      } else await expect(runtime.plan(issue, undefined, signal)).rejects.toThrow("interactive account");
      const pack = { ...settings, claude: undefined, checkoutSource: "review-pack-v1" as const, gitlabCredentialUri: undefined };
      const control = { getActorTemplate, createActorTemplate };
      const plan = await reviewActorPlan(control, cleanup.atespace, pack, "https://gitlab.example.invalid").plan(task, undefined, signal);
      const route = packCheckoutProject(cleanup.atespace, pack, control)!;
      expect(await route.matchesTemplate(task, plan.templateVersion, signal)).toBe(true);
      expect(await route.matchesTemplate(wrong, plan.templateVersion, signal)).toBe(false);
      expect(plan.rules[0]).toMatchObject({ https: { hostnames: ["review.example.invalid"],
        effects: { replaceHeaders: [{ header: "Authorization", actorJwt: { audiences: ["dev-agent-substrate-run-v1"] } }] } } });
      expect(plan.rules.slice(1).map(rule => rule.tlsPassthrough)).toEqual(gateway === "agy-native-oauth"
        ? ["oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com"]
          .map(host => ({ hostnames: [host], ports: { numbers: [443] } })) : []);
    }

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
