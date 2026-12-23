import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Task } from "@ci-agent/shared";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import type { NativeViewHoverPort } from "../../ports/review-view-hover.ts";
import type { SubstrateReviewOptions, SubstrateViewHoverOptions } from "./review-config.ts";
import { buildReviewStoreTemplate } from "./review-store-template.ts";
import { playwrightPreviewOrigin, type SubstrateActorResources } from "./review-template.ts";

export function reviewStoreFor(task: Task, review: SubstrateReviewOptions, hover: SubstrateViewHoverOptions,
  atespace: string, gitlabBaseUrl: string, testOrigins?: string[], resourcesOverride?: SubstrateActorResources) {
  const browser = review.playwright;
  const vue = hover.mixed ?? hover;
  const model = providerResolvedFromTask(task);
  if (!browser?.preparedVueStore || playwrightPreviewOrigin(browser.previewOrigin).hostname !== "127.0.0.1"
    || !vue.durableVueCache || !vue.vueRegistry || !isPinnedSubstrateReview(task) || task.privateReviewQuestion
    || task.agent !== "codex" || task.status !== "RUNNING" || !task.headSha || !task.mergeRequest
    || (task.mergeRequest.sourceProject && task.mergeRequest.sourceProject.id !== review.project.id)
    || task.project.id !== review.project.id || task.project.pathWithNamespace !== review.project.pathWithNamespace
    || !["MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger)
    || (task.payload as Record<string, unknown>).substrateVisualVerification !== "enabled"
    || model?.gateway !== "codex-native-oauth" || !model.model || !model.credentialId) return;
  const built = buildReviewStoreTemplate({
    atespace, workerSelector: review.workerSelector, resources: resourcesOverride ?? review.resources, reviewOrigin: review.reviewOrigin,
    images: { ...review.images, checkout: review.skillCheckoutImage ?? review.images.checkout, codex: browser.codexImage },
    playwright: browser, testOrigins, skillStore: Boolean(review.skillCheckoutImage),
    modelGateway: { model: model.model, effort: model.modelEffort },
  }, review, hover, new URL(gitlabBaseUrl).origin);
  // A hover-only Tag for identical refs must never contend for this review template's cache key.
  return { ...built, imageDigest: (hover.mixed?.vueImage ?? hover.image).split("@sha256:")[1]!,
    preparerDigest: vue.durableVueCache.preparerDigest,
    networkDigest: createHash("sha256").update(JSON.stringify(["review-vue", built.templateVersion,
      new URL(vue.vueRegistry).href])).digest("hex") };
}

export type ReviewStoreRecipe = NonNullable<ReturnType<typeof reviewStoreFor>>;
type Prepare = NonNullable<NativeViewHoverPort["runPrewarm"]>;

// Review hooks enqueue hover before the execution worker pins the model and visual decision.
// The original hover lanes run independently. Never let a queued parent block this worker.
export function withReviewStore(hover: NativeViewHoverPort, store: Pick<TaskStore, "getTask">,
  getRecipe: (parent: Task) => ReviewStoreRecipe | undefined | Promise<ReviewStoreRecipe | undefined>, prepare: (recipe: ReviewStoreRecipe) => Prepare): NativeViewHoverPort {
  const extra: Prepare = async (ctx, input) => {
    const task = ctx.task;
    const id = (task.payload as { reviewViewHover?: { reviewTaskId?: string } } | undefined)?.reviewViewHover?.reviewTaskId;
    const skipped = { status: "prewarmed" as const, preparedRoots: 0 };
    if (!id || typeof id !== "string" || !hover.supports(task)) return skipped;
    const deadline = performance.now() + input.budgetMs;
    for (let attempt = 0; attempt < 21; attempt++) {
      ctx.signal.throwIfAborted();
      const parent = await store.getTask(id);
      if (!parent || parent.id !== id || parent.status !== "RUNNING" || !isPinnedSubstrateReview(parent)
        || parent.agent !== "codex" || parent.project.id !== task.project.id
        || parent.project.pathWithNamespace !== task.project.pathWithNamespace || parent.generation !== task.generation
        || parent.mergeRequest?.iid !== task.mergeRequest?.iid || parent.headSha !== task.headSha) return skipped;
      const budgetMs = Math.floor(deadline - performance.now());
      if (budgetMs < 1000) return skipped;
      if ((parent.payload as Record<string, unknown>).substrateVisualVerification) {
        const recipe = await getRecipe(parent);
        return recipe ? prepare(recipe)(ctx, { ...input, budgetMs }) : skipped;
      }
      await delay(1000, undefined, { signal: ctx.signal });
    }
    return skipped;
  };
  return {
    language: hover.language, supports: hover.supports.bind(hover), supportsTargets: hover.supportsTargets?.bind(hover),
    run: hover.run.bind(hover),
    runReviewStorePrewarm: extra,
    async runPrewarm(ctx, input) {
      const [ordinary, review] = await Promise.allSettled([hover.runPrewarm!(ctx, input), extra(ctx, input)]);
      ctx.signal.throwIfAborted();
      if (ordinary.status === "rejected") throw ordinary.reason;
      if (review.status === "fulfilled" && review.value.status === "prewarmed") return ordinary.value;
      const reviewStoreFailure = review.status === "fulfilled" ? review.value.vueFailure ?? "failed" : "unconfirmed";
      return { ...ordinary.value, reviewStoreFailure, status: ordinary.value.status === "failed" ? "failed" : "partial" };
    },
  };
}
