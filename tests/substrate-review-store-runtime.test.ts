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
  expect(result.rules.map(rule => rule.https?.hostnames)).toEqual([["reviews.example.invalid"], ["git.example.test"]]);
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
