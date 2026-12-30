import { codingAgentAddon, isAgyIssuePlan, substrateAddonGateway, type CodingAgentAddon } from "../../coding-agent-addons.ts";
import { addonForRun } from "../../addon-pilot.ts";
import { readProjectTestEgress } from "../../project-test-egress.ts";
import { reviewTestEgress, testEgressRule, type ReviewTestEgress } from "./review-test-egress.ts";
import { waitForReviewStore, type ReviewStoreClaim, type ReviewStoreConsumer } from "./review-store-consumer.ts";
import { createHash } from "node:crypto";
import { runnerContextReuseFromPayload } from "../../context-reuse.ts";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { PrismaClient } from "@prisma/client";
import { isCodingAgentAddon, REVIEW_INDEX_AUDIENCE, type IndexScanAnalysis, type Task } from "@ci-agent/shared";
import { SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { TaskStore } from "../../store.ts";
import {
  readSystemSubstrateCapacity,
  resolveSubstrateActorResources,
  writeSystemSubstrateCapacity,
  type SubstrateActorCapacityOverride,
} from "./actor-capacity.ts";
import { workerPoolReader, workerPoolSource } from "./worker-pool.ts";
import { createNativeSessionComposition } from "./session-composition.ts";
import { createSubstrateProjectTools } from "./project-tools.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { hasSubstrateWorkerWaitMarker } from "../../runner-route.ts";
import { createSubstrateActorReaper } from "./actor-reaper.ts";
import { PrismaActorRunStore, type ActorRun } from "./actor-run-store.ts";
import { SubstrateActorService } from "./actor-service.ts";
import { agyOAuthRules, parseGlobalEgressAllowedRules, readSubstrateDeploymentConfig, readSubstrateRouterEndpoint, reviewEgressSettings,
  type InFlightCodexApproval, type ScopedMrImplementation, type SubstrateDependencyScanOptions, type SubstrateReviewOptions,
  type SubstrateViewHoverOptions, type SubstrateViewDiffOptions } from "./review-config.ts";
import { SubstrateDependencyScanDispatcher } from "./dependency-scan-dispatch.ts";
import { SubstrateDependencyScanReceipts } from "./dependency-scan-receipt.ts";
import { buildDependencyScanActorTemplate, buildReadOnlyActorTemplate } from "./dependency-scan-template.ts";
import { SubstrateReviewDispatcher, type ReviewLaunchPlan } from "./review-dispatch.ts";
import { SubstrateReviewReceipts } from "./review-receipt.ts";
import { SubstrateViewDiffDispatcher } from "./view-diff-dispatch.ts";
import { SubstrateViewDiffReceipts } from "./view-diff-receipt.ts";
import { SubstrateReviewIndexDispatcher } from "./review-index-dispatch.ts";
import { SubstrateReviewIndexReceipts } from "./review-index-receipt.ts";
import { isNativeDirectMr } from "./direct-implementation.ts";
import { matchesScopedMr } from "./approved-implementation.ts";
import { buildRebaseActorTemplate, buildReviewActorTemplate, ensureActorTemplate, matchesReviewActorTemplate, reviewActorTemplateVersion,
  type ActorTemplateControl as Control, type ReviewActorTemplateInput } from "./review-template.ts";
import type { NativeHoverProtocol, NativeViewHoverPort } from "../../ports/review-view-hover.ts";
import { SubstrateViewPrewarmReceipts } from "./view-prewarm-receipt.ts";
import { SubstrateViewHoverReceipts, type HoverReceiptPartition } from "./view-hover-receipt.ts";
import { SubstrateHoverCachePublisher } from "./hover-cache-publisher.ts";
import { createSubstrateHoverCacheSweep } from "./hover-cache-reaper.ts";
import { SubstrateHoverPreparedCache } from "./hover-prepared-cache.ts";
import { reviewStoreFor, withReviewStore } from "./review-store-runtime.ts";
import { SubstrateViewHoverDispatcher } from "./view-hover-dispatch.ts";
import { buildViewDiffActorTemplate, buildViewHoverActorTemplate, goHoverServices, type GoHoverNetwork } from "./view-diff-template.ts";

export function dependencyScanActorPlan(control: Control, atespace: string, scan: SubstrateDependencyScanOptions,
  gitlabBaseUrl: string, analysis?: IndexScanAnalysis, globalEgressAllowedHosts?: readonly string[]) {
  const gitlab = new URL(gitlabBaseUrl);
  if (gitlab.username || gitlab.password || gitlab.search || gitlab.hash) throw new Error("Invalid GitLab origin for dependency scan");
  const runtime = analysis ? scan.index : scan;
  if (!runtime) throw new Error("Substrate index scan requires a separately pinned image and resources");
  const { template, templateVersion, rules: baseRules } = buildDependencyScanActorTemplate({
    atespace, ...scan, ...runtime, repositoryOrigin: gitlab.origin, ...(analysis ? { analysis } : {}),
  });
  const rules = [...baseRules, ...parseGlobalEgressAllowedRules(globalEgressAllowedHosts, baseRules)];
  return {
    repositoryOrigin: gitlab.origin,
    plan: async (prior: { templateVersion: string } | undefined, signal: AbortSignal) => {
      if (prior && prior.templateVersion !== templateVersion) {
        throw new Error("Substrate dependency scan cannot resume startup on a different template version");
      }
      await ensureActorTemplate(control, template, signal);
      return { atespace, actorTemplate: template.metadata, templateVersion, rules };
    },
  };
}

export function viewDiffActorPlan(control: Control, atespace: string, options: SubstrateViewDiffOptions, gitlabBaseUrl: string,
  globalEgressAllowedHosts?: readonly string[]) {
  const gitlab = new URL(gitlabBaseUrl);
  if (gitlab.username || gitlab.password || gitlab.search || gitlab.hash) throw new Error("Invalid GitLab origin for view diff");
  const { template, templateVersion, rules: baseRules } = buildViewDiffActorTemplate({ atespace, ...options, repositoryOrigin: gitlab.origin });
  const rules = [...baseRules, ...parseGlobalEgressAllowedRules(globalEgressAllowedHosts, baseRules)];
  return {
    repositoryOrigin: gitlab.origin,
    plan: async (prior: { templateVersion: string } | undefined, signal: AbortSignal) => {
      if (prior && prior.templateVersion !== templateVersion) throw new Error("View diff cannot resume a different template version");
      await ensureActorTemplate(control, template, signal);
      return { atespace, actorTemplate: template.metadata, templateVersion, rules };
    },
  };
}

function viewHoverActorPlan(control: Control, atespace: string, options: SubstrateViewHoverOptions, gitlabBaseUrl: string,
  goNetwork?: GoHoverNetwork, globalEgressAllowedHosts?: readonly string[]) {
  const gitlab = new URL(gitlabBaseUrl);
  if (gitlab.username || gitlab.password || gitlab.search || gitlab.hash) throw new Error("Invalid GitLab origin for view hover");
  if (options.language === "go" && !goNetwork) throw new Error("Native Go hover requires active Go hover settings");
  if (options.language === "vue" && !options.vueRegistry) throw new Error("Native Vue hover requires an explicit package registry");
  const { template, templateVersion, rules: baseRules } = buildViewHoverActorTemplate({
    atespace, ...options, repositoryOrigin: gitlab.origin,
    goNetwork: options.language === "go" ? goNetwork : undefined,
    durableGoCache: Boolean(options.durableGoCache),
    vueRegistry: options.language === "vue" ? options.vueRegistry : undefined,
    durableVueCache: Boolean(options.durableVueCache),
  });
  const rules = [...baseRules, ...parseGlobalEgressAllowedRules(globalEgressAllowedHosts, baseRules)];
  return {
    repositoryOrigin: gitlab.origin,
    identity: async (signal: AbortSignal) => (await ensureActorTemplate(control, template, signal)).metadata.uid,
    plan: async (prior: { templateVersion: string } | undefined, signal: AbortSignal) => {
      if (prior && prior.templateVersion !== templateVersion) throw new Error("View hover cannot resume a different template version");
      await ensureActorTemplate(control, template, signal);
      return { atespace, actorTemplate: template.metadata, templateVersion, rules };
    },
  };
}

type ReviewRuntimeOptions = SubstrateReviewOptions & { codingAgentAddons?: CodingAgentAddon[] };

// Share only the pinned roles and pool. The scoped Actor has no GitLab egress credential or glab grant.
export function scopedMrPackOptions(review: SubstrateReviewOptions, scopedMrImplementation: ScopedMrImplementation): SubstrateReviewOptions {
  const { reviewOrigin, resources, workerSelector, images, skillCheckoutImage, model, allowMrFixPlan, approvedMrImplementation } = review;
  return { project: scopedMrImplementation.project, scopedMrImplementation, checkoutSource: "review-pack-v1",
    reviewOrigin, resources, workerSelector, images, skillCheckoutImage, model, allowMrFixPlan, approvedMrImplementation };
}

function reviewAddon(review: ReviewRuntimeOptions, task: Task, gateway?: string) {
  const entry = addonForRun(codingAgentAddon(review, task.agent), task, "substrate");
  const addon = substrateAddonGateway(entry);
  if (entry?.id === "addon-agy" && addon?.gateway === "gemini-apikey" && gateway === "agy-native-oauth" &&
      entry.login.includes("interactive")) return { ...addon, gateway };
  return addon;
}

export function packCheckoutProject(atespace: string, review: ReviewRuntimeOptions, control: Pick<Control, "getActorTemplate">) {
  if (review.checkoutSource !== "review-pack-v1") return;
  return {
    ...review.project, allowUpdatedReview: review.allowUpdatedReview, largeReviewScratch: review.largeReviewScratch,
    scopedMrImplementation: review.scopedMrImplementation,
    async matchesTemplate(task: Task, version: string, signal: AbortSignal) {
      if (review.scopedMrImplementation && !matchesScopedMr(review.scopedMrImplementation, task)) return false;
      const saved = providerResolvedFromTask(task);
      const addon = reviewAddon(review, task, saved?.gateway);
      if (task.agent !== "codex" && !addon) return false;
      if (saved?.gateway !== (addon?.gateway ?? "codex-native-oauth") || !saved.model || !saved.credentialId) return false;
      const playwright = (task.payload as Record<string, unknown>).substrateVisualVerification === "enabled"
        ? review.playwright : undefined;
      const resources = resolveSubstrateActorResources(review.resources);
      const images = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ? review.approvedMrImplementation?.images : review.images;
      if (!images) return false;
      const expected = buildReviewActorTemplate({ ...review, atespace, resources, playwright, skillStore: Boolean(review.skillCheckoutImage),
        images: { ...images, codex: playwright?.codexImage ?? images.codex,
          checkout: review.skillCheckoutImage ?? images.checkout },
        modelGateway: { model: saved.model, effort: saved.modelEffort, claudeImage: addon?.image, agyOAuth: saved.gateway === "agy-native-oauth" },
      });
      if (expected.templateVersion === version) return true;
      // Only resource limits can come from the run's pinned template. Capacity settings may have changed since launch.
      const pinned = await control.getActorTemplate({ atespace, name: `ci-review-${version}` }, signal);
      return !!pinned && reviewActorTemplateVersion({ ...expected.template, resources: pinned.resources }) === version;
    },
  };
}

export function reviewActorPlan(control: Control, atespace: string, review: ReviewRuntimeOptions,
  gitlabBaseUrl: string, park?: (scope: string, head: string, signal: AbortSignal) => Promise<void>,
  readContinuation?: () => Promise<InFlightCodexApproval | undefined>, consumer?: ReviewStoreConsumer,
  readTestOrigins?: ReviewTestEgress, globalEgressAllowedHosts?: readonly string[],
  readCapacity?: () => Promise<SubstrateActorCapacityOverride | undefined>) {
  const { images, playwright } = review;
  const resolvedDefaultResources = resolveSubstrateActorResources(review.resources);
  const plain = { ...review, resources: resolvedDefaultResources, playwright: undefined };
  const { gitlabOrigin, reviewOrigin, rules } = reviewEgressSettings(plain, gitlabBaseUrl, undefined, globalEgressAllowedHosts);
  const plainTemplate = { atespace, ...plain, reviewOrigin };
  const baseTemplate = buildReviewActorTemplate(plainTemplate);
  if (review.rebaseManagerImage && (!review.skillCheckoutImage || review.model.provider !== "codex-native-oauth")) {
    throw new Error("Native rebase requires a pinned dual-ref checkout and scoped Codex gateway");
  }
  if (playwright && images.codex.split("@")[1] === playwright.codexImage.split("@")[1]) {
    throw new Error("Substrate Playwright requires a separately pinned Codex image with the browser client");
  }
  const browser = playwright && { atespace, ...review, reviewOrigin, images: { ...images, codex: playwright.codexImage } };
  const browserRules = browser && reviewEgressSettings(review, gitlabBaseUrl, undefined, globalEgressAllowedHosts).rules;
  if (browser) buildReviewActorTemplate(browser);
  const approvedIssue = review.approvedIssueImplementation;
  const issueBrowser = approvedIssue?.playwright && {
    ...plainTemplate, playwright: approvedIssue.playwright,
    images: { codex: approvedIssue.playwright.codexImage, checkout: approvedIssue.images.checkout,
      manager: approvedIssue.playwright.managerImage },
  };
  if (issueBrowser) buildReviewActorTemplate(issueBrowser);
  const directManager = approvedIssue?.playwright?.directManagerImage;
  const directBrowser = issueBrowser && directManager
    ? { ...issueBrowser, images: { ...issueBrowser.images, manager: directManager } } : undefined;
  if (directBrowser) buildReviewActorTemplate(directBrowser);
  const apiKeyImages = [
    ...(review.claude ? [review.claude.image] : []),
    ...(review.codingAgentAddons ?? []).flatMap(addon => [
      substrateAddonGateway(addon)?.image,
      addon.pilot?.substrateGeminiImage ?? addon.pilot?.substrateAnthropicImage,
    ].filter((image): image is string => !!image)),
  ];
  for (const image of apiKeyImages) {
    if (review.model.provider !== "codex-native-oauth") throw new Error("Substrate API key reviews require a production model gateway configuration");
    const digest = image.split("@")[1];
    if ([images.codex, playwright?.codexImage].some(image => image && image.split("@")[1] === digest)) {
      throw new Error("Substrate API key reviews require an independent digest-pinned image");
    }
    buildReviewActorTemplate({ ...plainTemplate,
      modelGateway: { model: "claude", claudeImage: image } });
  }
  const browserFor = (task: Task | undefined) => {
    if (task?.agent !== "codex" || task.project.id !== review.project.id
      || task.project.pathWithNamespace !== review.project.pathWithNamespace) return;
    if (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION"
        && (task.payload as Record<string, unknown> | undefined)?.substrateVisualVerification === "enabled") return directBrowser;
    if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") return issueBrowser;
    if (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW" || task.trigger === "MR_UPDATED_REVIEW") {
      if ((task.payload as Record<string, unknown> | undefined)?.substrateVisualVerification === "enabled") return browser;
    }
  };
  return {
    gitlabOrigin,
    usesPlaywright: (task: Task | undefined) => Boolean(browserFor(task)),
    previewOriginFor: (task: Task) => {
      const origin = browserFor(task)?.playwright?.previewOrigin;
      return origin && new URL(origin).origin;
    },
    plan: async (task: Task | undefined, prior: ActorRun | undefined, signal: AbortSignal, claim?: ReviewStoreClaim,
      progress?: (phase: string) => Promise<void>): Promise<ReviewLaunchPlan> => {
      if (review.scopedMrImplementation && (!task || !matchesScopedMr(review.scopedMrImplementation, task))) {
        throw new Error("Substrate task is outside the scoped MR grant");
      }
      const saved = task && providerResolvedFromTask(task);
      const addon = task && reviewAddon(review, task, saved?.gateway);
      if (isCodingAgentAddon(task?.agent) && !addon) throw new Error("Substrate addon review is disabled");
      const claudeImage = task?.agent === "claude" ? review.claude?.image : addon?.image;
      if (task?.agent === "claude" && !claudeImage) throw new Error("Substrate Claude review is disabled");
      const gateway = addon?.gateway ?? (task?.agent === "claude" ? "claude-apikey"
        : review.model.provider === "codex-native-oauth" ? "codex-native-oauth" : undefined);
      const agyIssuePlan = task && isAgyIssuePlan(task);
      if (agyIssuePlan && gateway !== "agy-native-oauth") throw new Error("AGY Issue planning requires an interactive account");
      if (gateway && (saved?.gateway !== gateway || !saved.model || !saved.credentialId)) {
        throw new Error(gateway === "gemini-apikey" ? "Substrate review requires a saved Gemini API key model binding"
          : gateway === "agy-native-oauth" ? "Substrate review requires a saved AGY OAuth model binding"
          : gateway === "claude-apikey" ? "Substrate review requires a saved Claude API key model binding"
          : "Substrate review requires a saved Codex OAuth model binding");
      }
      const capacityOverride = await readCapacity?.().catch(() => undefined);
      const effectiveResources = resolveSubstrateActorResources(review.resources, capacityOverride);
      if (task?.trigger === "CI_REBASE" || task?.trigger === "CI_COMMITS") {
        if (!review.rebaseManagerImage || !review.skillCheckoutImage || gateway !== "codex-native-oauth" || !saved?.model) {
          throw new Error("Native rebase requires a configured resolver");
        }
        const rebase = buildRebaseActorTemplate({ ...plainTemplate, resources: effectiveResources, skillStore: true,
          images: { ...images, checkout: review.skillCheckoutImage },
          modelGateway: { model: saved.model, effort: saved.modelEffort },
        }, review.rebaseManagerImage);
        if (prior && prior.templateVersion !== rebase.templateVersion) {
          throw new Error("Native rebase requires its original trusted template");
        }
        await ensureActorTemplate(control, rebase.template, signal);
        return { atespace, actorTemplate: rebase.template.metadata, templateVersion: rebase.templateVersion, rules };
      }
      const mrWrite = task && (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task));
      const issueWrite = task && (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" || task.trigger === "ISSUE_PLANNED_IMPLEMENTATION");
      const approvedImplementation = mrWrite ? review.approvedMrImplementation : issueWrite ? review.approvedIssueImplementation : undefined;
      if (task && (mrWrite || issueWrite)
        && (!approvedImplementation || gateway !== "codex-native-oauth"
        || task.project.id !== review.project.id || task.project.pathWithNamespace !== review.project.pathWithNamespace)) {
        throw new Error("Substrate approved implementation is outside its configured Codex project");
      }
      const projectNotice = (task?.trigger === "PROFILE_CHANGE_NOTICE" || task?.trigger === "PROFILE_HARVEST") ? review.changeNotice : undefined;
      const browserForTask = browserFor(task);
      const testOrigins = task && browser && browserForTask === browser && readTestOrigins
        ? await readTestOrigins(task, review) : [];
      const agyOAuth = gateway === "agy-native-oauth";
      const selectedRules = agyOAuth ? agyOAuthRules(rules) : browserForTask === browser ? browserRules ?? rules : rules;
      const policy = testOrigins.length ? {
        rules: [...selectedRules, ...testOrigins.flatMap(testEgressRule)],
        // ActorService invokes this guard before reservation, policy creation and resume,
        // including after a slow prewarm or a wait for Worker capacity.
        assertTestEgress: async () => {
          if (JSON.stringify(await readTestOrigins!(task!, review)) !== JSON.stringify(testOrigins)) {
            throw new Error("Project test destinations changed before review startup");
          }
        },
      } : { rules: selectedRules };
      const templateInput = { ...(browserForTask ?? plainTemplate), resources: effectiveResources, testOrigins };
      const skillCheckout = !projectNotice && review.skillCheckoutImage;
      const imagesForTask = browserForTask?.images ?? approvedImplementation?.images ?? templateInput.images;
      const templateFor = (selectedImages: ReviewActorTemplateInput["images"]) => gateway && saved?.model
        ? buildReviewActorTemplate({ ...templateInput,
          modelGateway: { model: saved.model, effort: saved.modelEffort, claudeImage, agyOAuth, agyIssuePlan },
          ...(skillCheckout ? { skillStore: true, images: { ...selectedImages, checkout: skillCheckout } }
            : { images: selectedImages }),
          ...(projectNotice ? { projectReferenceOrigin: gitlabOrigin,
            images: { codex: review.images.codex, checkout: projectNotice.checkoutImage, manager: projectNotice.managerImage } } : {}),
        })
        : browserForTask
          ? buildReviewActorTemplate({ ...browserForTask, resources: effectiveResources })
          : capacityOverride ? buildReviewActorTemplate({ ...plainTemplate, resources: effectiveResources }) : baseTemplate;
      let refreshAfterStore = false;
      if (consumer && task && claim && browser && browserForTask === browser && (!prior || prior.sourceCache)) {
        try {
          const recipe = consumer.recipe(task, testOrigins, effectiveResources);
          if (recipe) {
            refreshAfterStore = true;
            const { template, templateVersion } = recipe;
            const uid = (await ensureActorTemplate(control, template, signal)).metadata.uid;
            if (!prior?.sourceCache) await progress?.("等待浏览器评审依赖缓存");
            const sourceCache = prior?.sourceCache ?? await waitForReviewStore(consumer, recipe, task, claim, uid, signal);
            signal.throwIfAborted();
            if (sourceCache && (!prior || (prior.templateVersion === templateVersion && prior.taskId === task.id &&
              prior.targetSha === task.headSha && prior.actorTemplate.name === template.metadata.name))) {
              return { atespace, actorTemplate: template.metadata, templateVersion, sourceCache, ...policy };
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          if (prior) throw error;
          // An unavailable optional store must not suppress an ordinary review.
        }
      }
      if (prior?.sourceCache) throw new Error("Cannot resume a prepared review on a different template");
      let { template, templateVersion } = templateFor(imagesForTask);
      // Private sessions, browser profiles, and inherited workspaces cannot use stateless review recovery.
      const scope = !browserForTask && task?.agent === "codex" && gateway === "codex-native-oauth" &&
        task.id && task.mergeRequest?.iid && task.generation && task.triggerActor?.gitlabUserId && !task.privateReviewQuestion &&
        ["MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger) &&
        !runnerContextReuseFromPayload(task.payload)?.inheritContext
        ? [task.project.id, task.project.pathWithNamespace, task.mergeRequest.iid, task.generation, task.triggerActor.gitlabUserId,
          saved?.credentialId, task.mergeRequest.sourceBranch, task.mergeRequest.targetBranch] : undefined;
      let continuation: { original: ActorRun; assertApproved: () => Promise<void> } | undefined;
      if (prior && prior.templateVersion !== templateVersion) {
        const approval = review.inFlightCodex;
        const wrongVersion = () => new Error("Substrate review cannot resume startup on a different template version");
        if (!scope || !task || task.status !== "RUNNING" || !hasSubstrateWorkerWaitMarker(task) ||
            task.project.id !== review.project.id || task.project.pathWithNamespace !== review.project.pathWithNamespace ||
            !approval || !readContinuation || Date.parse(approval.expiresAt) <= Date.now() ||
            prior.progress.state !== "starting" || !prior.progress.actorUid || !prior.progress.policyUid ||
            prior.taskId !== task.id || prior.runId !== task.id || prior.targetSha !== task.headSha) throw wrongVersion();
        const original = templateFor({ ...imagesForTask, codex: approval.image });
        if (prior.templateVersion !== original.templateVersion || prior.actorTemplate.atespace !== original.template.metadata.atespace ||
            prior.actorTemplate.name !== original.template.metadata.name) throw wrongVersion();
        ({ template, templateVersion } = original);
        const assertApproved = async () => {
          const current = await readContinuation();
          if (current?.image !== approval.image || current.templateUid !== approval.templateUid ||
              current.templateResourceVersion !== approval.templateResourceVersion || current.expiresAt !== approval.expiresAt ||
              Date.parse(approval.expiresAt) <= Date.now()) throw wrongVersion();
          const actual = await control.getActorTemplate(original.template.metadata, signal);
          if (Date.parse(approval.expiresAt) <= Date.now() || !actual || actual.metadata.deleteTime ||
              actual.metadata.uid !== approval.templateUid || actual.metadata.version !== approval.templateResourceVersion ||
              !matchesReviewActorTemplate(actual, original.template)) throw wrongVersion();
        };
        continuation = { original: prior, assertApproved };
      } else {
        await ensureActorTemplate(control, template, signal);
      }
      if (scope && task) {
        const reviewScope = createHash("sha256").update(JSON.stringify([...scope, templateVersion, rules])).digest("hex");
        if (!prior && task.headSha) await park?.(reviewScope, task.headSha, signal);
        return { atespace, actorTemplate: template.metadata, templateVersion, reviewScope,
          rules: reviewEgressSettings(plain, gitlabBaseUrl, task.id, globalEgressAllowedHosts).rules, ...(continuation && { continuation }) };
      }
      return { atespace, actorTemplate: template.metadata, templateVersion, ...(refreshAfterStore && { refreshAfterStore }), ...policy };
    },
  };
}

export async function loadSubstrateRuntime(input: {
  configFile: string;
  codingAgentAddons?: CodingAgentAddon[];
  gitlabBaseUrl: string;
  issuer?: string;
  /** Internal wiring only. Requires the matching, verified deployment pins. */
  projectEnvironmentRevision?: (projectId: number) => Promise<string | undefined>;
  retryReviewStore?: ReviewStoreConsumer["retry"];
  hoverProtocol?: NativeHoverProtocol;
  goHoverNetwork?: GoHoverNetwork;
  db: PrismaClient;
  store?: TaskStore;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest" | "getBranchHeadSha"> & Partial<Pick<GitLabClient, "getIssue">>;
  glabProxyKey?: Buffer;
  globalEgressAllowedHosts?: readonly string[];
  onCleanupError(runId: string): void;
  onCancelledActorReleased?(taskId: string, runId: string): Promise<void>;
}) {
  const { cleanup: { atespace, ...connection }, review, additionalReviews = [], scopedMrImplementation,
    session, projectToolRouter, dependencyScan, viewDiff, viewHover } = await readSubstrateDeploymentConfig(input.configFile);
  const readToolEndpoint = projectToolRouter && (() => readSubstrateRouterEndpoint(projectToolRouter));
  // Confirm an explicit binding at boot and read rotated credentials for each Actor.
  await readToolEndpoint?.();
  if (review?.allowUpdatedReview && review.model.provider !== "codex-native-oauth") {
    throw new Error("Native updated review requires native Codex OAuth");
  }
  if (review?.changeNotice && review.model.provider !== "codex-native-oauth") {
    throw new Error("Native project notices require native Codex OAuth");
  }
  if (session && !input.store) throw new Error("Substrate Session requires the owned Task Store");
  if (review && !input.issuer) throw new Error("Substrate review requires an Actor JWT issuer");
  if (viewHover && (!input.issuer || !input.hoverProtocol)) throw new Error("Substrate view hover requires an Actor JWT issuer and the hover protocol");
  if (dependencyScan && !input.issuer) throw new Error("Substrate dependency scan requires an Actor JWT issuer");
  if (viewDiff && !input.issuer) throw new Error("Substrate view diff requires an Actor JWT issuer");
  let control: SubstrateControlClient;
  try { control = new SubstrateControlClient(connection); }
  catch { throw new Error("Could not initialize Substrate runtime control client"); }
  try {
    const runs = new PrismaActorRunStore(input.db);
    const actors = new SubstrateActorService(runs, control);
    const cacheStore = new SubstrateHoverPreparedCache(input.db);
    const cacheSweep = createSubstrateHoverCacheSweep(cacheStore, control, atespace, input.onCleanupError);
    const reaper = createSubstrateActorReaper(input.db, actors, atespace, input.onCleanupError, cacheSweep,
      input.onCancelledActorReleased);
    if ((review?.allowMrFixPlan || review?.allowIssuePlan || review?.allowViewExplanation || review?.allowViewGeneration) && review.model.provider !== "codex-native-oauth") {
      throw new Error("Substrate plans and review view explanations require native Codex OAuth");
    }
    const viewHoverReceipts = viewHover && input.hoverProtocol
      ? new SubstrateViewHoverReceipts(input.db, new URL(input.gitlabBaseUrl).origin, input.hoverProtocol) : undefined;
    const viewPrewarmReceipts = viewHover && (viewHover.language === "go" || viewHover.language === "vue" || viewHover.mixed)
      ? new SubstrateViewPrewarmReceipts(input.db, new URL(input.gitlabBaseUrl).origin) : undefined;
    const reviewIndexReceipts = [review, ...additionalReviews].some(row => row?.allowUpdatedReview && row.indexImage)
      ? new SubstrateReviewIndexReceipts(input.db, new URL(input.gitlabBaseUrl).origin) : undefined;
    const testEgressReservedHosts = [`https://${connection.address}`, connection.authority && `https://${connection.authority}`,
      input.gitlabBaseUrl, input.issuer, review?.reviewOrigin, session?.routerOrigin, projectToolRouter?.routerOrigin,
      viewHover?.viewHoverOrigin, viewHover?.vueRegistry, viewHover?.mixed?.vueRegistry, viewDiff?.viewDiffOrigin,
      dependencyScan?.scanOrigin, ...(input.goHoverNetwork ? goHoverServices(input.goHoverNetwork).services : [])]
      .flatMap(value => value && URL.parse(value)?.hostname ? [new URL(value).hostname] : []);
    const readTestOrigins = reviewTestEgress(id => readProjectTestEgress(input.db, id), testEgressReservedHosts);
    const codingAgentAddons = input.codingAgentAddons?.filter(substrateAddonGateway) ?? [];
    const primary = review;
    const makeDispatcher = (review: SubstrateReviewOptions, additional: SubstrateReviewDispatcher[] = []) => {
      const index = review?.allowUpdatedReview && review.gitlabCredentialUri && review.indexImage ? buildReadOnlyActorTemplate({
        atespace, image: review.indexImage, workerSelector: review.workerSelector, resources: review.resources,
        scanOrigin: review.reviewOrigin, repositoryOrigin: new URL(input.gitlabBaseUrl).origin,
        gitlabReadCredentialUri: review.gitlabCredentialUri,
      }, { name: "review-index", originKey: "CI_AGENT_REVIEW_INDEX", audience: REVIEW_INDEX_AUDIENCE }) : undefined;
      const reviewIndexes = index && reviewIndexReceipts && review && new SubstrateReviewIndexDispatcher({
        project: review.project, gitlabBaseUrl: input.gitlabBaseUrl, runs, actors, receipts: reviewIndexReceipts,
        plan: async (prior, signal) => {
          if (prior && prior.templateVersion !== index.templateVersion) throw new Error("Substrate review index template changed");
          await ensureActorTemplate(control, index.template, signal);
          return { atespace, actorTemplate: index.template.metadata, templateVersion: index.templateVersion, rules: index.rules };
        },
      });
      return new SubstrateReviewDispatcher({
        projectEnvironmentRevision: input.projectEnvironmentRevision,
        project: review.project, scopedMrImplementation: review.scopedMrImplementation,
        gitlab: input.gitlab, runs, actors, receipts: new SubstrateReviewReceipts(input.db),
        initialReviewBackend: review.initialReviewBackend,
        modelProvider: review.model.provider, allowMrFixPlan: review.allowMrFixPlan, allowIssuePlan: review.allowIssuePlan,
        allowRebase: review.rebaseManagerImage !== undefined,
        allowApprovedMrImplementation: review.approvedMrImplementation !== undefined,
        allowApprovedIssueImplementation: review.approvedIssueImplementation !== undefined,
        allowViewGeneration: review.allowViewGeneration,
        allowViewExplanation: review.allowViewExplanation,
        allowUpdatedReview: review.allowUpdatedReview,
        fullUpdateOnly: review.checkoutSource === "review-pack-v1",
        skillStore: Boolean(review.skillCheckoutImage && review.model.provider === "codex-native-oauth"),
        buildCodeIndexes: reviewIndexes ? reviewIndexes.build.bind(reviewIndexes) : undefined,
        allowProjectChangeNotice: review.changeNotice !== undefined,
        claudeEnabled: Boolean(review.claude),
        codingAgentAddons,
        ...reviewActorPlan(control, atespace, { ...review, codingAgentAddons }, input.gitlabBaseUrl, reaper.parkPredecessor,
          review === primary ? async () => (await readSubstrateDeploymentConfig(input.configFile)).review?.inFlightCodex : undefined,
          review === primary && review.playwright?.preparedVueStore && viewHover && viewPrewarmReceipts && input.hoverProtocol && input.store
            ? { receipts: viewPrewarmReceipts, cache: cacheStore, retry: input.retryReviewStore,
              recipe: (task, origins, resources) => reviewStoreFor(task, review, viewHover, atespace, input.gitlabBaseUrl, origins, resources) } : undefined,
          readTestOrigins, review.scopedMrImplementation ? undefined : input.globalEgressAllowedHosts, () => readSystemSubstrateCapacity(input.db)),
      }, additional);
    };
    const routes: SubstrateReviewOptions[] = [...additionalReviews];
    if (review && scopedMrImplementation) routes.push(scopedMrPackOptions(review, scopedMrImplementation));
    const dispatcher = review && makeDispatcher(review, routes.map(row => makeDispatcher(row)));
    const scanPlan = dependencyScan && dependencyScanActorPlan(control, atespace, dependencyScan, input.gitlabBaseUrl, undefined, input.globalEgressAllowedHosts);
    const scanReceipts = scanPlan && new SubstrateDependencyScanReceipts(input.db, scanPlan.repositoryOrigin);
    const indexPlans = dependencyScan?.index && {
      typescript: dependencyScanActorPlan(control, atespace, dependencyScan, input.gitlabBaseUrl, "typescript", input.globalEgressAllowedHosts),
      mixed: dependencyScanActorPlan(control, atespace, dependencyScan, input.gitlabBaseUrl, "mixed", input.globalEgressAllowedHosts),
    };
    const dependencyGoScan = dependencyScan && scanPlan && scanReceipts && new SubstrateDependencyScanDispatcher({
      project: dependencyScan.project, gitlabBaseUrl: input.gitlabBaseUrl, gitlab: input.gitlab, runs, actors,
      receipts: scanReceipts, plan: scanPlan.plan,
      ...(indexPlans ? { indexPlan: (analysis, prior, signal) => indexPlans[analysis].plan(prior, signal) } : {}),
    });
    const viewPlan = viewDiff && viewDiffActorPlan(control, atespace, viewDiff, input.gitlabBaseUrl, input.globalEgressAllowedHosts);
    const viewDiffReceipts = viewPlan && new SubstrateViewDiffReceipts(input.db, viewPlan.repositoryOrigin);
    const nativeViewDiff = viewDiff && viewPlan && viewDiffReceipts && new SubstrateViewDiffDispatcher({
      project: viewDiff.project, gitlab: input.gitlab, gitlabBaseUrl: input.gitlabBaseUrl,
      receipts: viewDiffReceipts, runs, actors, plan: viewPlan.plan,
    });
    const privateExecute = review?.privateQuestion
      ? (await import("./private-question-runtime.ts")).createPrivateQuestionExecutor({
        atespace, review, control, runs, actors,
        ...(input.globalEgressAllowedHosts?.length ? { globalEgressAllowedHosts: input.globalEgressAllowedHosts } : {}),
        onCleanupError: input.onCleanupError,
      }) : undefined;
    const interactive = session && review && input.issuer && input.store ? await createNativeSessionComposition({
      db: input.db, store: input.store, issuer: input.issuer, gitlabOrigin: input.gitlabBaseUrl, atespace,
      review, settings: session, control, runs, actors, additionalReviews, codingAgentAddons,
      ...(input.glabProxyKey ? { glabProxyKey: input.glabProxyKey } : {}),
      ...(input.globalEgressAllowedHosts?.length ? { globalEgressAllowedHosts: input.globalEgressAllowedHosts } : {}),
    }) : undefined;
    const planActors = interactive && review?.plannotator
      ? (await import("./plannotator-runtime.ts")).createPlanActors({
        db: input.db, project: review.project, workerSelector: review.workerSelector, image: review.plannotator.image,
        atespace, control, actors, readEndpoint: interactive.readEndpoint, onCleanupError: input.onCleanupError,
      }) : undefined;
    let nativeViewHover: NativeViewHoverPort | undefined;
    if (viewHover && viewHoverReceipts && input.hoverProtocol) {
      // Only selectors with no conflicting labels can share a Worker.
      const reviewProjects = [review, ...additionalReviews].flatMap(route => route &&
        Object.entries(route.workerSelector).every(([key, value]) =>
          viewHover.workerSelector[key] === undefined || viewHover.workerSelector[key] === value) ? [route.project.id] : []);
      const dispatch = (options: SubstrateViewHoverOptions, partition?: HoverReceiptPartition) => {
        const { plan, identity } = viewHoverActorPlan(control, atespace, options, input.gitlabBaseUrl, input.goHoverNetwork, input.globalEgressAllowedHosts);
        const cacheOptions = options.durableGoCache ?? options.durableVueCache;
        const go = input.goHoverNetwork;
        const registry = options.durableVueCache ? URL.parse(options.vueRegistry ?? "")?.href : undefined;
        const cacheNetwork = options.durableGoCache && go ? [go.goProxy, go.goSumDb] : registry ? [registry] : undefined;
        return new SubstrateViewHoverDispatcher({
          project: options.project, language: options.language, partition, gitlab: input.gitlab, gitlabBaseUrl: input.gitlabBaseUrl,
          receipts: viewHoverReceipts, prewarmReceipts: viewPrewarmReceipts, runs, actors, plan,
          reviewWaiting: viewPrewarmReceipts && (() => viewPrewarmReceipts.hasWaitingReview(reviewProjects)),
          ...(cacheNetwork && cacheOptions && { preparedCache: {
            publisher: new SubstrateHoverCachePublisher(cacheStore, control), store: cacheStore, templateUid: identity,
            imageDigest: options.image.split("@sha256:")[1]!, preparerDigest: cacheOptions.preparerDigest,
            networkDigest: createHash("sha256").update(JSON.stringify(cacheNetwork)).digest("hex"),
          } }),
        });
      };
      const mixed = viewHover.mixed;
      nativeViewHover = mixed ? input.hoverProtocol.composeMixed({
        ts: dispatch({ ...viewHover, language: "ts" }, "ts"),
        go: dispatch({ ...viewHover, language: "go", image: mixed.goImage, durableGoCache: mixed.durableGoCache }, "go"),
        vue: dispatch({ ...viewHover, language: "vue", image: mixed.vueImage,
          vueRegistry: mixed.vueRegistry, durableVueCache: mixed.durableVueCache }, "vue"),
      }) : dispatch(viewHover);
      if (review?.playwright?.preparedVueStore && viewPrewarmReceipts && input.store) {
        nativeViewHover = withReviewStore(nativeViewHover, input.store,
          async task => {
            const override = await readSystemSubstrateCapacity(input.db).catch(() => undefined);
            const effectiveResources = resolveSubstrateActorResources(review.resources, override);
            return reviewStoreFor(task, review, viewHover, atespace, input.gitlabBaseUrl, await readTestOrigins(task, review), effectiveResources);
          },
          ({ template, templateVersion, prewarmRules, imageDigest, preparerDigest, networkDigest }) => {
            const producer = new SubstrateViewHoverDispatcher({
              project: viewHover.project, language: "vue", reviewStoreOnly: true, gitlab: input.gitlab,
              gitlabBaseUrl: input.gitlabBaseUrl, receipts: viewHoverReceipts, prewarmReceipts: viewPrewarmReceipts,
              runs, actors, preparedCache: {
                publisher: new SubstrateHoverCachePublisher(cacheStore, control), imageDigest, preparerDigest, networkDigest,
                templateUid: async signal => (await ensureActorTemplate(control, template, signal)).metadata.uid,
              },
              plan: async (prior, signal) => {
                if (prior && prior.templateVersion !== templateVersion) throw new Error("Review store template changed");
                await ensureActorTemplate(control, template, signal);
                return { atespace, actorTemplate: template.metadata, templateVersion, rules: prewarmRules };
              },
            });
            return producer.runPrewarm.bind(producer);
          });
      }
    }
    const readPool = workerPoolReader(connection);
    // A previous process can have reserved a recording before Playwright was disabled.
    reaper.watchSeals();
    return {
      dispatcher, testEgressReservedHosts, testEgressCidrs: review?.testEgressCidrs,
      testEgressProject: review?.model.provider === "codex-native-oauth" && review.playwright?.previewOrigin === "http://127.0.0.1:4173"
        ? review.project : undefined,
      scopedMrImplementation,
      checkoutProjects: routes.flatMap(row => packCheckoutProject(atespace, { ...row, codingAgentAddons }, control) ?? []),
      previewReviews: [review, ...additionalReviews].flatMap(row =>
        row?.model.provider === "codex-native-oauth" && row.playwright &&
          new URL(row.playwright.previewOrigin).origin === "http://127.0.0.1:4173"
          ? [row.project] : []),
      privateQuestion: review && privateExecute && input.issuer
        ? { project: review.project, issuer: input.issuer, execute: privateExecute } : undefined,
      capacity: review ? {
        read: async () => {
          const override = await readSystemSubstrateCapacity(input.db);
          return {
            defaults: resolveSubstrateActorResources(review.resources),
            override: override ?? null,
            effective: resolveSubstrateActorResources(review.resources, override),
          };
        },
        write: async (override: SubstrateActorCapacityOverride | null, updatedByUserId?: number) => {
          const saved = await writeSystemSubstrateCapacity(input.db, override, updatedByUserId);
          return {
            defaults: resolveSubstrateActorResources(review.resources),
            override: saved ?? null,
            effective: resolveSubstrateActorResources(review.resources, saved),
          };
        },
      } : undefined,
      workers: readPool && input.store
        ? workerPoolSource(atespace, readPool, input.db, control, input.store, {
          review, session: interactive && review, reviewIndex: review?.allowUpdatedReview && review.indexImage ? review : undefined,
          playwright: review?.playwright && review, claude: review?.claude && review,
          rebase: review?.rebaseManagerImage ? review : undefined,
          mrImplementation: review?.approvedMrImplementation && review,
          issueImplementation: review?.approvedIssueImplementation && review,
          changeNotice: review?.changeNotice && review,
          dependencyScan, dependencyIndex: dependencyScan?.index && {
            workerSelector: dependencyScan.workerSelector, resources: dependencyScan.index.resources,
          }, viewDiff,
        }) : undefined,
      changeNoticeProject: review?.changeNotice ? review.project : undefined,
      interactive,
      planActors,
      projectToolBackend(projectId: number) {
        const route: SubstrateReviewOptions | undefined = [review, ...routes].find(row => row?.project.id === projectId);
        const readEndpoint = readToolEndpoint ?? interactive?.readEndpoint;
        if (!route || !readEndpoint) return;
        const { workerSelector, resources, images } = route;
        const { rules } = reviewEgressSettings({ ...route, playwright: undefined }, input.gitlabBaseUrl, undefined,
          route.scopedMrImplementation ? undefined : input.globalEgressAllowedHosts);
        return createSubstrateProjectTools({ control, atespace, workerSelector, resources,
          helperImage: images.codex, readEndpoint, rules });
      },
      dependencyGoScan,
      nativeViewDiff,
      nativeViewHover,
      nativeSymbolProjects: new Set([review?.project.id, viewDiff?.project.id, viewHover?.project.id].filter((id): id is number => id !== undefined)),
      viewHoverReceipts, viewPrewarmReceipts,
      viewDiffReceipts,
      scanReceipts,
      reviewIndexReceipts,
      claudeGatewayProject: review && (review.claude || codingAgentAddons.length) ? review.project : undefined,
      additionalGatewayProjects: additionalReviews.map(({ project, allowUpdatedReview }) => ({ ...project, allowUpdatedReview })),
      modelGatewayProject: review?.model.provider === "codex-native-oauth" ? review.project : undefined,
      reviewOriginForProject: (projectId: number): string | undefined =>
        [review, ...additionalReviews].find(row => row?.project.id === projectId)?.reviewOrigin,
      reap: async () => {
        await Promise.all([reaper.reap(), interactive?.sessions.reconcileSuspensions(atespace)]);
      },
      close: async () => {
        try { await Promise.all([reaper.close(), interactive?.sessions.detachAll(), planActors?.close()]); }
        finally { control.close(); }
      },
    };
  } catch (error) {
    control.close();
    throw error;
  }
}
