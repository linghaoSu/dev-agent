import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";
import type { SubstrateControlClient, SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import type { TaskStore } from "../../store.ts";
import type { ActorRunStore } from "./actor-run-store.ts";
import type { SubstrateActorService } from "./actor-service.ts";
import { readSubstrateSessionRouter, reviewEgressSettings, type SubstrateReviewOptions, type SubstrateSessionOptions } from "./review-config.ts";
import { registerSubstrateSessionBoot, SUBSTRATE_SESSION_AUDIENCE } from "./session-boot-intake.ts";
import { SubstrateSessionBootStore } from "./session-boot-store.ts";
import { registerSubstrateSessionCheckout, SubstrateSessionCheckoutStore } from "./session-checkout.ts";
import { SubstrateSessionIdleStore } from "./session-idle-store.ts";
import { SubstrateSessionModelStore } from "./session-model-store.ts";
import { NativeSubstrateSessionRuntime } from "./session-runtime.ts";
import { ensureSessionActorTemplate } from "./session-template.ts";
import { supportsTurnBoot } from "./session-turn-boot.ts";
import { ForegroundSessionTurns, type SessionTurnAnswers } from "./session-turn-foreground.ts";
import { holdSubstrateSessionTeardown } from "./session-teardown.ts";

interface CompositionInput {
  db: PrismaClient;
  store: TaskStore;
  issuer: string;
  gitlabOrigin: string;
  atespace: string;
  review: SubstrateReviewOptions;
  settings: SubstrateSessionOptions;
  control: SubstrateControlClient;
  runs: ActorRunStore;
  actors: SubstrateActorService;
  /** Supplied only by the server with an operational answer path. */
  turnAnswers?: SessionTurnAnswers;
}

export async function createNativeSessionComposition(config: CompositionInput) {
  const { db, store, issuer, atespace, settings, review, runs, actors, control } = config;
  const { rules: reviewRules, gitlabOrigin, reviewOrigin } = reviewEgressSettings(review, config.gitlabOrigin);
  const reviewHost = new URL(reviewOrigin).hostname;
  const gitlabHost = new URL(gitlabOrigin).hostname;
  const rules: SubstrateEgressRule[] = reviewRules.flatMap<SubstrateEgressRule>(rule => {
    const https = rule.https;
    if (!https) return [];
    if (https.hostnames.includes(gitlabHost)) return [rule];
    if (!https.hostnames.includes(reviewHost)) return [];
    return [{ https: { ...https, effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
      actorJwt: { audiences: [SUBSTRATE_SESSION_AUDIENCE], expirationSeconds: "300" },
    }] } } }];
  });
  if (rules.length !== 2) throw new Error("Invalid native Session Actor egress configuration");
  const router = await readSubstrateSessionRouter(settings);
  const boot = new SubstrateSessionBootStore(db);
  const idle = new SubstrateSessionIdleStore(db);
  const model = new SubstrateSessionModelStore(db);
  const templateInput = {
    atespace, workerSelector: review.workerSelector, resources: review.resources, sessionOrigin: reviewOrigin, images: settings.images,
  };
  const turns = settings.turnSelection?.sessionImage === settings.images.session && review.privateQuestion?.codexImage === review.images.codex
    ? config.turnAnswers : undefined;
  const sessions = new NativeSubstrateSessionRuntime({
    turns: turns && new ForegroundSessionTurns(turns, store, idle),
    sessions: store, project: review.project, actors, runs, control, idle, ...router,
    currentBoot: (taskId, sessionId, actorUid) => boot.current(taskId, sessionId, actorUid),
    reserveTeardown: owner => holdSubstrateSessionTeardown(db, owner),
    stageModel: binding => model.stage(binding),
    async plan(task, opening, _user, signal) {
      if (!task.headSha) throw new Error("Substrate Session requires a fixed checkout revision");
      const template = await ensureSessionActorTemplate(control, templateInput, signal);
      return { ...template, runId: opening.id, sessionId: opening.id, taskId: task.id, targetSha: task.headSha, atespace, rules };
    },
  });

  function register(app: FastifyInstance) {
    registerSubstrateSessionCheckout(app, new SubstrateSessionCheckoutStore(db), issuer);
    registerSubstrateSessionBoot(app, {
      issuer, capabilitySecret: router.capabilitySecret, store: boot,
      async launch(binding) {
        const [run, opening] = await Promise.all([runs.get(binding.sessionId), store.getSession(binding.taskId)]);
        if (!run || opening?.id !== binding.sessionId || run.progress.actorUid !== binding.actorUid) return;
        const enabled = turns && await supportsTurnBoot(control, templateInput, run, binding, AbortSignal.timeout(1500));
        const [selected, inputRevision] = await Promise.all([
          model.active({ ...run.actor, uid: binding.actorUid }),
          idle.inputRevision({ taskId: opening.taskId, sessionId: opening.id, openedAt: opening.createdAt, gitlabUserId: binding.gitlabUserId }),
        ]);
        if (selected?.bootId !== binding.bootId || inputRevision === undefined) return;
        return { ...(enabled && { turnSelectionVersion: 1 as const }), origin: reviewOrigin, model: selected.model, ...(selected.effort ? { effort: selected.effort } : {}), inputRevision };
      },
    });
  }
  return { sessions, register, issuer, readEndpoint: router.readEndpoint };
}
