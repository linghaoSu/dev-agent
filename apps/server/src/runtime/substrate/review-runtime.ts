import type { GitLabClient } from "@ci-agent/gitlab";
import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import { SubstrateControlClient, SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { createSubstrateActorReaper } from "./actor-reaper.ts";
import { PrismaActorRunStore } from "./actor-run-store.ts";
import { SubstrateActorService } from "./actor-service.ts";
import { readSubstrateDeploymentConfig, reviewEgressSettings, type SubstrateReviewOptions } from "./review-config.ts";
import { SubstrateReviewDispatcher } from "./review-dispatch.ts";
import { SubstrateReviewReceipts } from "./review-receipt.ts";
import { buildReviewActorTemplate, matchesReviewActorTemplate } from "./review-template.ts";

type Control = Pick<SubstrateControlClient, "getActorTemplate" | "createActorTemplate">;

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
      let actual = await control.getActorTemplate(template.metadata, signal);
      if (!actual) {
        try { actual = await control.createActorTemplate(template, signal); }
        catch (error) {
          if (!(error instanceof SubstrateControlError) || error.code !== 6) throw error;
          actual = await control.getActorTemplate(template.metadata, signal);
        }
      }
      if (!actual || !matchesReviewActorTemplate(actual, template)) {
        throw new Error("Substrate review template does not match its pinned configuration");
      }
      return { atespace, actorTemplate: template.metadata, templateVersion, rules };
    },
  };
}

export async function loadSubstrateRuntime(input: {
  configFile: string;
  gitlabBaseUrl: string;
  issuer?: string;
  db: PrismaClient;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest"> & Partial<Pick<GitLabClient, "getIssue" | "getBranchHeadSha">>;
  onCleanupError(runId: string): void;
}) {
  const { cleanup: { atespace, ...connection }, review } = await readSubstrateDeploymentConfig(input.configFile);
  if (review && !input.issuer) throw new Error("Substrate review requires an Actor JWT issuer");
  let control: SubstrateControlClient;
  try { control = new SubstrateControlClient(connection); }
  catch { throw new Error("Could not initialize Substrate runtime control client"); }
  try {
    const runs = new PrismaActorRunStore(input.db);
    const actors = new SubstrateActorService(runs, control);
    const reaper = createSubstrateActorReaper(input.db, actors, atespace, input.onCleanupError);
    if ((review?.allowMrFixPlan || review?.allowIssuePlan || review?.allowRebase || review?.allowApprovedMrImplementation) && review.model.provider !== "codex-native-oauth") {
      throw new Error("Substrate plans, rebase and approved implementation require native Codex OAuth");
    }
    const dispatcher = review ? new SubstrateReviewDispatcher({
      project: review.project, gitlab: input.gitlab, runs, actors, receipts: new SubstrateReviewReceipts(input.db),
      modelProvider: review.model.provider, allowMrFixPlan: review.allowMrFixPlan, allowIssuePlan: review.allowIssuePlan, allowRebase: review.allowRebase,
      allowApprovedMrImplementation: review.allowApprovedMrImplementation,
      ...reviewActorPlan(control, atespace, review, input.gitlabBaseUrl),
    }) : undefined;
    return {
      dispatcher,
      modelGatewayProject: review?.model.provider === "codex-native-oauth" ? review.project : undefined,
      reap: reaper.reap,
      close: async () => { try { await reaper.close(); } finally { control.close(); } },
    };
  } catch (error) {
    control.close();
    throw error;
  }
}
