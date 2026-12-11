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
  if (review.claude) {
    if (review.model.provider !== "codex-native-oauth") throw new Error("Substrate Claude requires a production model gateway configuration");
    if (review.claude.image.split("@")[1] === review.images.codex.split("@")[1]) {
      throw new Error("Substrate Claude requires an independent digest-pinned image");
    }
    buildReviewActorTemplate({ atespace, ...review, reviewOrigin,
      modelGateway: { model: "claude", claudeImage: review.claude.image } });
  }
  return {
    gitlabOrigin,
    plan: async (task: Task | undefined, prior: { templateVersion: string } | undefined, signal: AbortSignal) => {
      const gateway = task?.agent === "claude"
        ? review.claude && "claude-apikey"
        : review.model.provider === "codex-native-oauth" ? "codex-native-oauth" : undefined;
      if (task?.agent === "claude" && !gateway) throw new Error("Substrate Claude review is disabled");
      const saved = task && providerResolvedFromTask(task);
      if (gateway && (saved?.gateway !== gateway || !saved.model || !saved.credentialId)) {
        throw new Error(gateway === "claude-apikey" ? "Substrate review requires a saved Claude API key model binding"
          : "Substrate review requires a saved Codex OAuth model binding");
      }
      const { template, templateVersion } = gateway && saved?.model
        ? buildReviewActorTemplate({ atespace, ...review, reviewOrigin, modelGateway: { model: saved.model, effort: saved.modelEffort,
          ...(gateway === "claude-apikey" ? { claudeImage: review.claude!.image } : {}),
        } })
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
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest">;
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
    const dispatcher = review ? new SubstrateReviewDispatcher({
      project: review.project, gitlab: input.gitlab, runs, actors, receipts: new SubstrateReviewReceipts(input.db),
      modelProvider: review.model.provider,
      claudeEnabled: Boolean(review.claude),
      ...reviewActorPlan(control, atespace, review, input.gitlabBaseUrl),
    }) : undefined;
    return {
      dispatcher,
      claudeGatewayProject: review?.claude ? review.project : undefined,
      modelGatewayProject: review?.model.provider === "codex-native-oauth" ? review.project : undefined,
      reap: reaper.reap,
      close: async () => { try { await reaper.close(); } finally { control.close(); } },
    };
  } catch (error) {
    control.close();
    throw error;
  }
}
