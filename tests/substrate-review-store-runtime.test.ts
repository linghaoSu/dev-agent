import { goHoverServices } from "../apps/server/src/runtime/substrate/view-diff-template.ts";
import { defaultReviewViewHoverConfig } from "../apps/server/src/config.ts";
import type { Task } from "../packages/shared/src/index.ts";
import type { SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";
import { reviewActorPlan } from "../apps/server/src/runtime/substrate/review-runtime.ts";
import { waitForReviewStore } from "../apps/server/src/runtime/substrate/review-store-consumer.ts";
import { expect, it, vi } from "vitest";
import type { NativeViewHoverPort } from "../apps/server/src/ports/review-view-hover.ts";
import { reviewStoreFor, withReviewStore } from "../apps/server/src/runtime/substrate/review-store-runtime.ts";

const pin = (image: string, c: string) => "ghcr.io/example/" + image + "@sha256:" + c.repeat(64);
const project = { id: 17, pathWithNamespace: "test/trial" };
const resources = { cpuMillicores: 1000, memoryBytes: 1073741824 };
const workerSelector = { workload: "review" };
const browser = { image: pin("playwright", "c"), codexImage: pin("browser-codex", "d"), previewOrigin: "http://127.0.0.1:4173" };
const review = { project, workerSelector, resources, reviewOrigin: "https://reviews.example.invalid",
  images: { codex: pin("codex", "a"), manager: pin("manager", "b"), checkout: pin("checkout", "e") },
  model: { provider: "codex-native-oauth" as const }, gitlabCredentialUri: "ate-secret://provider/example/read" };
const hover = { project, workerSelector, resources, viewHoverOrigin: review.reviewOrigin, language: "vue" as const,
  gitlabReadCredentialUri: review.gitlabCredentialUri, vueRegistry: "https://packages.example.invalid",
  durableVueCache: { preparerDigest: "a".repeat(64) }, image: pin("dev-agent-substrate-vue-hover-durable", "f") };
const task = { id: "review", project, headSha: "a".repeat(40), mergeRequest: { iid: 9 }, generation: 1,
  trigger: "SLASH_REVIEW", status: "RUNNING", agent: "codex", payload: { runnerSubstrateReview: true,
    substrateVisualVerification: "enabled", providerResolved: { actual: "custom", gateway: "codex-native-oauth",
      model: "fixture", credentialId: "private-id" } } } as unknown as Task;
const build = (source: Task) => reviewStoreFor(source, { ...review, playwright: { ...browser, preparedVueStore: true } },
  hover, "ci-agent", "https://git.example.test");

it("uses ordinary images by default, and never forwards credentials or grants model access to the preparer", () => {
  for (const preparedVueStore of [undefined, false]) {
    expect(reviewStoreFor(task, { ...review, playwright: { ...browser, preparedVueStore } },
      hover, "ci-agent", "https://git.example.test")).toBeUndefined();
  }
  expect(build({ ...task, project: { ...project, pathWithNamespace: "elsewhere/project" } })).toBeUndefined();
  expect(build({ ...task, trigger: "ISSUE_PLANNED_IMPLEMENTATION" })).toBeUndefined();
  expect(build({ ...task, payload: { ...(task.payload as object), substrateVisualVerification: "off" } })).toBeUndefined();
  const recipe = build(task)!;
  expect(recipe.template.containers.find(c => c.name === "coding-agent")?.image).toBe(browser.codexImage);
  expect(JSON.stringify(recipe)).not.toContain("private-id");
  expect(recipe.prewarmRules.map(rule => rule.https?.hostnames)).toEqual([
    ["reviews.example.invalid"], ["git.example.test"], ["packages.example.invalid"],
  ]);
  expect(recipe.networkDigest).toMatch(/^[a-f0-9]{64}$/);
});

it("joins the exact hover parent only, keeps the ordinary lane separate, and respects cancellation", async () => {
  const getTask = vi.fn(async () => task);
  const producer = vi.fn().mockResolvedValue({ status: "prewarmed", preparedRoots: 1, cachePublished: true });
  const ordinary = vi.fn().mockResolvedValue({ status: "prewarmed", preparedRoots: 2 });
  const lane = withReviewStore({ supports: () => true, run: vi.fn(), runPrewarm: ordinary },
    { getTask }, build, () => producer);
  const prepare = lane.runPrewarm!;
  const signal = new AbortController();
  const ctx = { task: { ...task, trigger: "MR_REVIEW_VIEW_HOVER", payload: {
    reviewViewHover: { reviewTaskId: task.id } } }, signal: signal.signal } as unknown as Parameters<NonNullable<NativeViewHoverPort["runPrewarm"]>>[0];
  const input = { baseSha: "b".repeat(40), startSha: "c".repeat(40), budgetMs: 30_000 };
  getTask.mockResolvedValueOnce({ ...task, headSha: "d".repeat(40) });
  await prepare(ctx, input);
  expect(producer).not.toHaveBeenCalled();
  await expect(prepare(ctx, input)).resolves.toEqual({ status: "prewarmed", preparedRoots: 2 });
  expect(producer).toHaveBeenCalledOnce();
  producer.mockRejectedValueOnce(new Error("unavailable"));
  await expect(prepare(ctx, input)).resolves.toEqual({ status: "partial", preparedRoots: 2, reviewStoreFailure: "unconfirmed" });
  producer.mockResolvedValueOnce({ status: "failed", preparedRoots: 0, vueFailure: "head-timeout" });
  ordinary.mockResolvedValueOnce({ status: "partial", preparedRoots: 1, vueFailure: "base-lockfile" });
  await expect(prepare(ctx, input)).resolves.toEqual({ status: "partial", preparedRoots: 1,
    vueFailure: "base-lockfile", reviewStoreFailure: "head-timeout" });
  expect(ordinary).toHaveBeenCalledTimes(4);
  await expect(lane.runReviewStorePrewarm!(ctx, input)).resolves.toMatchObject({ cachePublished: true });
  getTask.mockResolvedValueOnce({ ...task, generation: 2 });
  await expect(lane.runReviewStorePrewarm!(ctx, input)).resolves.toMatchObject({ preparedRoots: 0 });
  expect(ordinary).toHaveBeenCalledTimes(4);
  signal.abort();
  await expect(prepare(ctx, input)).rejects.toThrow();
  expect(producer).toHaveBeenCalledTimes(4);
});

const claim = { runOwner: "review-1", baseSha: "b".repeat(40), startSha: "c".repeat(40) };
const uid = "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf";
const source = { cacheKey: "e".repeat(64), atespace: "ci-agent", name: "pkg", uid };
const signal = new AbortController().signal;
const fixture = () => ({
  cache: { get: vi.fn(async () => source) },
  receipts: { reviewStoreDigest: vi.fn(async (): Promise<string | undefined> => "9".repeat(64)),
    reviewStorePending: vi.fn(async (): Promise<"preparing" | undefined> => "preparing") },
  recipe: build,
});

it("launches the restored template with only the ordinary loopback review policy", async () => {
  const consumer = fixture();
  const control = { getActorTemplate: vi.fn(async () => undefined), createActorTemplate: vi.fn(async (template: SubstrateActorTemplateSpec) =>
    ({ ...template, metadata: { ...template.metadata, uid, version: "1" } })) };
  const runtime = reviewActorPlan(control, "ci-agent", { ...review, playwright: { ...browser, preparedVueStore: true } },
    "https://git.example.test", undefined, undefined, consumer);
  const result = await runtime.plan(task, undefined, signal, claim);
  expect(result.sourceCache).toEqual(source);
  expect(result.actorTemplate).toEqual(build(task)!.template.metadata);
  expect(result.rules.filter(rule => rule.https).map(rule => rule.https?.hostnames)).toEqual([["reviews.example.invalid"], ["git.example.test"]]);
  expect(consumer.cache.get).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/), uid);
  expect(consumer.receipts.reviewStoreDigest).toHaveBeenCalledWith({ taskId: task.id, runOwner: claim.runOwner },
    { headSha: task.headSha, baseSha: claim.baseSha, startSha: claim.startSha }, uid);
  consumer.cache.get.mockRejectedValueOnce(new Error("cache unavailable"));
  const fallback = await runtime.plan(task, undefined, signal, claim);
  expect(fallback.sourceCache).toBeUndefined();
  expect(fallback.actorTemplate).not.toEqual(result.actorTemplate);
  expect(fallback.rules).toEqual(result.rules);
});

it("waits during a live first prewarm only and aborts with the review", async () => {
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const consumer = fixture();
    const abort = new AbortController();
    const consume = () => waitForReviewStore(consumer, build(task)!, task, claim, uid, abort.signal,
      async ms => { elapsed += ms; });
    consumer.receipts.reviewStoreDigest.mockImplementation(async () => elapsed >= 308_000 ? "9".repeat(64) : undefined);
    await expect(consume()).resolves.toEqual(source);
    expect(elapsed).toBeGreaterThanOrEqual(308_000);
    elapsed = 0;
    consumer.receipts.reviewStorePending.mockResolvedValueOnce(undefined);
    await expect(consume()).resolves.toBeUndefined();
    expect(elapsed).toBe(3000);
    elapsed = 0;
    consumer.receipts.reviewStoreDigest.mockResolvedValue(undefined);
    await expect(consume()).resolves.toBeUndefined();
    expect(elapsed).toBe(365_000);
    elapsed = 0;
    consumer.receipts.reviewStoreDigest.mockImplementationOnce(async () => {
      elapsed = 365_001;
      return "9".repeat(64);
    });
    await expect(consume()).resolves.toBeUndefined();
    expect(consumer.cache.get).toHaveBeenCalledTimes(1);
    elapsed = 0;
    consumer.receipts.reviewStoreDigest.mockImplementationOnce(async () => {
      abort.abort();
      return "9".repeat(64);
    });
    await expect(consume()).rejects.toThrow();
    abort.abort();
    await expect(consume()).rejects.toThrow();
  } finally { clock.mockRestore(); }
});

it("rechecks a skipped ordinary producer once and shares the original wait deadline", async () => {
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const base = fixture();
    const retry = vi.fn(async () => {});
    const after = vi.fn(async (): Promise<string | undefined> => elapsed >= 3000 ? "skipped" : undefined);
    const consumer = { ...base, retry, receipts: { ...base.receipts, reviewStoreRetryAfter: after } };
    base.receipts.reviewStoreDigest.mockResolvedValue(undefined);
    base.receipts.reviewStorePending.mockResolvedValueOnce(undefined);
    await expect(waitForReviewStore(consumer, build(task)!, task, claim, uid, signal,
      async ms => { elapsed += ms; })).resolves.toBeUndefined();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledWith(task, claim, "skipped", expect.any(AbortSignal));
    expect(elapsed).toBe(365_000);
  } finally {
    clock.mockRestore();
  }
});

it("isolates explicit preview egress from producer, adjacent reviews and stale cache grants", async () => {
  const { reviewTestEgress } = await import("../apps/server/src/runtime/substrate/review-test-egress.ts");
  const git = "https://git.example.test";
  const origin = "https://api.example.test:8443";
  const read = vi.fn(async (_id: number) => [origin]);
  const pick = reviewTestEgress(read, [new URL(git).hostname, new URL(review.reviewOrigin).hostname]);
  const options = { ...review, playwright: { ...browser, preparedVueStore: true } };
  const plain = { ...task, payload: { ...(task.payload as object), substrateVisualVerification: "off", testEgressOrigins: [origin] } };
  for (const other of [plain, { ...task, project: { ...project, id: 88 } }, { ...task, project: { ...project, pathWithNamespace: "elsewhere/renamed" } },
    { ...task, mergeRequest: { ...task.mergeRequest, sourceProject: { id: 88 } } }, { ...task, privateReviewQuestion: true },
    ...["ISSUE_PLANNED_IMPLEMENTATION", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "SLASH_FIX", "MR_REVIEW_VIEW_HOVER"].map(trigger => ({ ...task, trigger }))]) {
    expect(await pick(other as Task, options)).toEqual([]);
  }
  expect(await pick(task, { ...options, checkoutSource: "review-pack-v1" })).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  const recipe = (parent: Task, origins?: string[]) => reviewStoreFor(parent, options, hover, "ci-agent", git, origins)!;
  const withApi = recipe(task, [origin]);
  expect(withApi.networkDigest).not.toBe(build(task)!.networkDigest);
  expect(withApi.prewarmRules).toEqual(build(task)!.prewarmRules);
  expect(withApi.template.containers.find(c => c.name === "playwright")!.args).toEqual(["review-store", origin]);
  expect(JSON.stringify(withApi.template.containers.filter(c => c.name !== "playwright"))).not.toContain(origin);
  const control = { getActorTemplate: vi.fn(async () => undefined), createActorTemplate: vi.fn(async (template: SubstrateActorTemplateSpec) =>
    ({ ...template, metadata: { ...template.metadata, uid, version: "1" } })) };
  const runtime = reviewActorPlan(control, "ci-agent", options, git, undefined, undefined, { ...fixture(), recipe }, pick);
  const [cached, uncached, ordinary] = await Promise.all([
    runtime.plan(task, undefined, signal, claim), runtime.plan(task, undefined, signal), runtime.plan(plain, undefined, signal),
  ]);
  expect(read).toHaveBeenCalledWith(project.id);
  expect(cached.actorTemplate).toEqual(withApi.template.metadata);
  expect(uncached.actorTemplate).not.toEqual(cached.actorTemplate);
  expect(ordinary.rules).toHaveLength(3);
  expect(cached.rules).toEqual([...ordinary.rules, { tlsPassthrough: { hostnames: ["api.example.test"], ports: { numbers: [8443] } } }]);
  expect(uncached.rules).toEqual(cached.rules);
  await cached.assertTestEgress!();
  read.mockResolvedValue([]);
  await expect(cached.assertTestEgress!()).rejects.toThrow("destinations changed");
  expect((await runtime.plan(task, undefined, signal, claim)).actorTemplate).toEqual(build(task)!.template.metadata);
  read.mockResolvedValue(["http://*.example.test:*"]);
  expect((await runtime.plan(task, undefined, signal)).rules).toEqual(ordinary.rules);
  read.mockResolvedValue(["http://api.team.test:8080", "http://api.team.test", "https://*.test.team.test:*"]);
  const many = await runtime.plan(task, undefined, signal);
  expect(many.rules.slice(ordinary.rules.length)).toEqual([
    { http: { hostnames: ["api.team.test"], ports: { numbers: [80] } } },
    { http: { hostnames: ["api.team.test"], ports: { numbers: [8080] } } },
    { tlsPassthrough: { hostnames: ["*.test.team.test"], ports: { all: {} } } },
  ]);
  const ip = "https://192.168.223.44:8443";
  const dns = "http://*.team.test:*";
  read.mockResolvedValue([ip, dns]);
  expect(await pick(task, options)).toEqual([dns, ip]);
  expect(await pick(task, { ...options, testEgressCidrs: [] })).toEqual([]);
  expect(await pick(task, { ...options, testEgressCidrs: ["10.0.0.0/8"] })).toEqual([]);
  const cidr = { ...options, testEgressCidrs: ["192.168.223.44/32"] };
  const ipRuntime = reviewActorPlan(control, "ci-agent", cidr, git, undefined, undefined, { ...fixture(), recipe }, pick);
  const slots = [dns, ip];
  for (const activeClaim of [claim, undefined]) {
    control.createActorTemplate.mockClear();
    const selected = await ipRuntime.plan(task, undefined, signal, activeClaim);
    expect(selected.rules).toEqual([...ordinary.rules, { http: { hostnames: ["*.team.test"], ports: { all: {} } } }]);
    const containers = control.createActorTemplate.mock.calls.at(-1)![0].containers;
    expect(containers.find(c => c.name === "management")!.args).toEqual([
      ...(activeClaim ? ["manager"] : []), "--review-test-apis", JSON.stringify(slots),
    ]);
    expect(containers.find(c => c.name === "playwright")!.args).toEqual([...(activeClaim ? ["review-store"] : []), ...slots]);
    expect(recipe(task, slots).prewarmRules).toEqual(build(task)!.prewarmRules);
    read.mockResolvedValue([dns, ip]);
    await selected.assertTestEgress!();
    read.mockResolvedValue([dns]);
    await expect(selected.assertTestEgress!()).rejects.toThrow("destinations changed");
    read.mockResolvedValue([ip, dns]);
  }
  read.mockResolvedValue([git]);
  expect((await runtime.plan(task, undefined, signal)).rules).toEqual(ordinary.rules);
});

it("reserves the real Go service hosts without looking up a comma-separated GOPROXY or a checksum key", () => {
  const hosts = (network: Parameters<typeof goHoverServices>[0]) =>
    goHoverServices(network).services.map(value => new URL(value).hostname);
  expect(hosts(defaultReviewViewHoverConfig("/tmp"))).toEqual(["proxy.golang.org", "sum.golang.org"]);
  expect(hosts({ goProxy: "https://a.example.test, https://b.example.test/modules,direct",
    goSumDb: "checksum.test+key https://mirror.example.test:4443/log" }))
    .toEqual(["a.example.test", "b.example.test", "mirror.example.test"]);
  expect(hosts({ goProxy: "https://a.example.test", goSumDb: "checksum.test+key" }))
    .toEqual(["a.example.test", "checksum.test"]);
  expect(hosts({ goProxy: "https://a.example.test", goSumDb: "off" })).toEqual(["a.example.test"]);
});
