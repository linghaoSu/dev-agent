import type { GitLabClient } from "@ci-agent/gitlab";
import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import { SubstrateControlClient, SubstrateControlError, type SubstrateActorTemplateSpec } from "@ci-agent/runner/src/substrate/control.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { createSubstrateActorReaper } from "./actor-reaper.ts";
import { PrismaActorRunStore } from "./actor-run-store.ts";
import { SubstrateActorService } from "./actor-service.ts";
import { readSubstrateDeploymentConfig, reviewEgressSettings, type SubstrateDependencyScanOptions, type SubstrateReviewOptions, type SubstrateViewDiffOptions } from "./review-config.ts";
import { SubstrateDependencyScanDispatcher } from "./dependency-scan-dispatch.ts";
import { SubstrateDependencyScanReceipts } from "./dependency-scan-receipt.ts";
import { buildDependencyScanActorTemplate } from "./dependency-scan-template.ts";
import { SubstrateReviewDispatcher } from "./review-dispatch.ts";
import { SubstrateReviewReceipts } from "./review-receipt.ts";
import { SubstrateViewDiffDispatcher } from "./view-diff-dispatch.ts";
import { SubstrateViewDiffReceipts } from "./view-diff-receipt.ts";
import { buildViewDiffActorTemplate } from "./view-diff-template.ts";
import { buildReviewActorTemplate, matchesReviewActorTemplate } from "./review-template.ts";

type Control = Pick<SubstrateControlClient, "getActorTemplate" | "createActorTemplate">;

async function ensureActorTemplate(control: Control, template: SubstrateActorTemplateSpec, signal: AbortSignal) {
  let actual = await control.getActorTemplate(template.metadata, signal);
  if (!actual) {
    try { actual = await control.createActorTemplate(template, signal); }
    catch (error) {
      if (!(error instanceof SubstrateControlError) || error.code !== 6) throw error;
      actual = await control.getActorTemplate(template.metadata, signal);
    }
  }
  if (!actual || !matchesReviewActorTemplate(actual, template)) {
    throw new Error("Substrate Actor template does not match its pinned configuration");
  }
}

export function dependencyScanActorPlan(control: Control, atespace: string, scan: SubstrateDependencyScanOptions,
  gitlabBaseUrl: string) {
  const gitlab = new URL(gitlabBaseUrl);
  if (gitlab.username || gitlab.password || gitlab.search || gitlab.hash) throw new Error("Invalid GitLab origin for dependency scan");
  const { template, templateVersion, rules } = buildDependencyScanActorTemplate({ atespace, ...scan, repositoryOrigin: gitlab.origin });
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

export function viewDiffActorPlan(control: Control, atespace: string, options: SubstrateViewDiffOptions, gitlabBaseUrl: string) {
  const gitlab = new URL(gitlabBaseUrl);
  if (gitlab.username || gitlab.password || gitlab.search || gitlab.hash) throw new Error("Invalid GitLab origin for view diff");
  const { template, templateVersion, rules } = buildViewDiffActorTemplate({ atespace, ...options, repositoryOrigin: gitlab.origin });
  return {
    repositoryOrigin: gitlab.origin,
    plan: async (prior: { templateVersion: string } | undefined, signal: AbortSignal) => {
      if (prior && prior.templateVersion !== templateVersion) throw new Error("View diff cannot resume a different template version");
      await ensureActorTemplate(control, template, signal);
      return { atespace, actorTemplate: template.metadata, templateVersion, rules };
    },
  };
}

export function reviewActorPlan(control: Control, atespace: string, review: SubstrateReviewOptions,
  gitlabBaseUrl: string) {
  const { gitlabOrigin, reviewOrigin, rules } = reviewEgressSettings(review, gitlabBaseUrl);
  const baseTemplate = buildReviewActorTemplate({ atespace, ...review, reviewOrigin });
  return {
    gitlabOrigin,
    plan: async (task: Task | undefined, prior: { templateVersion: string } | undefined, signal: AbortSignal) => {
      const nativeOAuth = review.model.provider === "codex-native-oauth";
      const saved = task && providerResolvedFromTask(task);
      if (nativeOAuth && (saved?.gateway !== "codex-native-oauth" || !saved.model || !saved.credentialId)) {
        throw new Error("Substrate review requires a saved Codex OAuth model binding");
      }
      const { template, templateVersion } = nativeOAuth && saved?.model
        ? buildReviewActorTemplate({ atespace, ...review, reviewOrigin, modelGateway: { model: saved.model, effort: saved.modelEffort } })
        : baseTemplate;
      if (prior && prior.templateVersion !== templateVersion) {
        throw new Error("Substrate review cannot resume startup on a different template version");
      }
      await ensureActorTemplate(control, template, signal);
      return { atespace, actorTemplate: template.metadata, templateVersion, rules };
    },
  };
}

export async function loadSubstrateRuntime(input: {
  configFile: string;
  gitlabBaseUrl: string;
  issuer?: string;
  db: PrismaClient;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest" | "getBranchHeadSha">;
  onCleanupError(runId: string): void;
}) {
  const { cleanup: { atespace, ...connection }, review, dependencyScan, viewDiff } = await readSubstrateDeploymentConfig(input.configFile);
  if (review && !input.issuer) throw new Error("Substrate review requires an Actor JWT issuer");
  if (viewDiff && !input.issuer) throw new Error("Substrate view diff requires an Actor JWT issuer");
  if (dependencyScan && !input.issuer) throw new Error("Substrate dependency scan requires an Actor JWT issuer");
  let control: SubstrateControlClient;
  try { control = new SubstrateControlClient(connection); }
  catch { throw new Error("Could not initialize Substrate runtime control client"); }
  try {
    const runs = new PrismaActorRunStore(input.db);
    const actors = new SubstrateActorService(runs, control);
    const reaper = createSubstrateActorReaper(input.db, actors, atespace, input.onCleanupError);
    const dispatcher = review ? new SubstrateReviewDispatcher({
      project: review.project, gitlab: input.gitlab, runs, actors, receipts: new SubstrateReviewReceipts(input.db),
      modelProvider: review.model.provider,
      ...reviewActorPlan(control, atespace, review, input.gitlabBaseUrl),
    }) : undefined;
    const scanPlan = dependencyScan && dependencyScanActorPlan(control, atespace, dependencyScan, input.gitlabBaseUrl);
    const scanReceipts = scanPlan && new SubstrateDependencyScanReceipts(input.db, scanPlan.repositoryOrigin);
    const dependencyGoScan = dependencyScan && scanPlan && scanReceipts && new SubstrateDependencyScanDispatcher({
      project: dependencyScan.project, gitlabBaseUrl: input.gitlabBaseUrl, gitlab: input.gitlab, runs, actors,
      receipts: scanReceipts, plan: scanPlan.plan,
    });
    const viewPlan = viewDiff && viewDiffActorPlan(control, atespace, viewDiff, input.gitlabBaseUrl);
    const viewDiffReceipts = viewPlan && new SubstrateViewDiffReceipts(input.db, viewPlan.repositoryOrigin);
    const nativeViewDiff = viewDiff && viewPlan && viewDiffReceipts && new SubstrateViewDiffDispatcher({
      project: viewDiff.project, gitlab: input.gitlab, gitlabBaseUrl: input.gitlabBaseUrl,
      receipts: viewDiffReceipts, runs, actors, plan: viewPlan.plan,
    });
    return {
      dispatcher,
      nativeViewDiff,
      viewDiffReceipts,
      requiresWorkerShutdown: Boolean(dispatcher || dependencyGoScan || nativeViewDiff),
      dependencyGoScan,
      scanReceipts,
      modelGatewayProject: review?.model.provider === "codex-native-oauth" ? review.project : undefined,
      reap: reaper.reap,
      close: async () => { try { await reaper.close(); } finally { control.close(); } },
    };
  } catch (error) {
    control.close();
    throw error;
  }
}
