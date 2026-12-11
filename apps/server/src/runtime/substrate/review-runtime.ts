import type { GitLabClient } from "@ci-agent/gitlab";
import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import { SubstrateControlClient, SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import type { TaskStore } from "../../store.ts";
import { createNativeSessionComposition } from "./session-composition.ts";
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
  store?: TaskStore;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest">;
  onCleanupError(runId: string): void;
}) {
  const { cleanup: { atespace, ...connection }, review, session } = await readSubstrateDeploymentConfig(input.configFile);
  if (session && !input.store) throw new Error("Substrate Session requires the owned Task Store");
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
      ...reviewActorPlan(control, atespace, review, input.gitlabBaseUrl),
    }) : undefined;
    const interactive = session && review && input.issuer && input.store ? await createNativeSessionComposition({
      db: input.db, store: input.store, issuer: input.issuer, gitlabOrigin: input.gitlabBaseUrl, atespace,
      review, settings: session, control, runs, actors,
    }) : undefined;
    return {
      dispatcher, interactive,
      modelGatewayProject: review?.model.provider === "codex-native-oauth" ? review.project : undefined,
      reap: reaper.reap,
      close: async () => {
        try { await Promise.all([reaper.close(), interactive?.sessions.detachAll()]); }
        finally { control.close(); }
      },
    };
  } catch (error) {
    control.close();
    throw error;
  }
}
