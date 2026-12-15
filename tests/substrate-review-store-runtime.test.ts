import type { Task } from "../packages/shared/src/index.ts";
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
  const prepare = withReviewStore({ supports: () => true, run: vi.fn(), runPrewarm: ordinary },
    { getTask }, build, () => producer).runPrewarm!;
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
  await expect(prepare(ctx, input)).resolves.toEqual({ status: "partial", preparedRoots: 2 });
  expect(ordinary).toHaveBeenCalledTimes(3);
  signal.abort();
  await expect(prepare(ctx, input)).rejects.toThrow();
  expect(producer).toHaveBeenCalledTimes(2);
});
