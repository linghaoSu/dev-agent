import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";
import type { SubstrateControlClient, SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import type { TaskStore } from "../../store.ts";
import { agyTerminalImage, type CodingAgentAddon } from "../../coding-agent-addons.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { sessionInstructions } from "../../project-instructions.ts";
import { glabClientConfigForOrigin, issueGlabProxyGrant } from "../../glab-proxy-grant.ts";
import type { ActorRunStore } from "./actor-run-store.ts";
import type { SubstrateActorService } from "./actor-service.ts";
import { agyOAuthRules, parseGlobalEgressAllowedRules, readSubstrateSessionRouter, reviewEgressSettings, type SubstrateAdditionalReview, type SubstrateReviewOptions, type SubstrateSessionOptions } from "./review-config.ts";
import { registerSubstrateSessionBoot, SUBSTRATE_SESSION_AUDIENCE } from "./session-boot-intake.ts";
import { SubstrateSessionBootStore } from "./session-boot-store.ts";
import { registerSubstrateSessionCheckout, SubstrateSessionCheckoutStore } from "./session-checkout.ts";
import { SubstrateSessionIdleStore } from "./session-idle-store.ts";
import { SubstrateSessionModelStore } from "./session-model-store.ts";
import { NativeSubstrateSessionRuntime } from "./session-runtime.ts";
import { sessionPackLease } from "./session-pack-lease.ts";
import { sessionActorTemplate, ensureSessionActorTemplate } from "./session-template.ts";
import { holdSubstrateSessionTeardown } from "./session-teardown.ts";

interface CompositionInput {
  db: PrismaClient;
  store: TaskStore;
  issuer: string;
  gitlabOrigin: string;
  atespace: string;
  review: SubstrateReviewOptions;
  settings: SubstrateSessionOptions;
  additionalReviews: readonly SubstrateAdditionalReview[];
  codingAgentAddons?: CodingAgentAddon[];
  control: SubstrateControlClient;
  runs: ActorRunStore;
  actors: SubstrateActorService;
  glabProxyKey?: Buffer;
  globalEgressAllowedHosts?: readonly string[];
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
  const packRules = rules.filter(rule => rule.https?.hostnames.includes(reviewHost));
  rules.push(...parseGlobalEgressAllowedRules(config.globalEgressAllowedHosts, rules));
  const router = await readSubstrateSessionRouter(settings);
  const boot = new SubstrateSessionBootStore(db);
  const idle = new SubstrateSessionIdleStore(db);
  const model = new SubstrateSessionModelStore(db);
  const templateInput = {
    atespace, workerSelector: review.workerSelector, resources: review.resources, sessionOrigin: reviewOrigin, images: settings.images,
  };
  const terminal = agyTerminalImage(config, review.project);
  const agy = terminal ? (() => {
    if (packRules.length !== 1 || terminal.split("@")[1] === settings.images.session.split("@")[1]) {
      throw new Error("Invalid isolated AGY terminal configuration");
    }
    const input = { ...templateInput, images: { ...settings.images, session: terminal }, packProject: review.project };
    return { project: review.project, templateVersion: sessionActorTemplate(input).version, gitlabOrigin,
      agentAddon: "addon-agy" as const, input };
  })() : undefined;
  const secondary = new Map(config.additionalReviews.flatMap(route => {
    if (!route.sessionImages) return [];
    if (packRules.length !== 1) throw new Error("Invalid secondary Session intake");
    const input = { packProject: route.project, atespace, workerSelector: route.workerSelector, resources: route.resources,
      sessionOrigin: reviewOrigin, images: route.sessionImages };
    const templateVersion = sessionActorTemplate(input).version;
    return [[route.project.id, { project: route.project, templateVersion, gitlabOrigin, input,
      allowUpdatedReview: route.allowUpdatedReview === true }] as const];
  }));
  const sessions = new NativeSubstrateSessionRuntime({
    secondary, agyTerminal: !!agy,
    sessions: store, project: review.project, actors, runs, control, idle, ...router,
    currentBoot: (taskId, sessionId, actorUid) => boot.current(taskId, sessionId, actorUid),
    reserveTeardown: owner => holdSubstrateSessionTeardown(db, owner),
    stageModel: binding => model.stage(binding),
    async plan(task, opening, _user, signal) {
      if (!task.headSha) throw new Error("Substrate Session requires a fixed checkout revision");
      const extra = task.agent === "addon-agy" ? agy : secondary.get(task.project.id);
      if (task.agent === "addon-agy" && !extra) throw new Error("AGY terminal is disabled");
      if (!extra && task.project.id !== review.project.id) throw new Error("Session project changed");
      const template = await ensureSessionActorTemplate(control, extra?.input ?? templateInput, signal);
      return { ...template, runId: opening.id, sessionId: opening.id, taskId: task.id, targetSha: task.headSha, atespace,
        rules: task.agent === "addon-agy" && providerResolvedFromTask(task)?.gateway === "agy-native-oauth"
          ? agyOAuthRules(packRules) : extra ? packRules : rules };
    },
  });

  function register(app: FastifyInstance) {
    registerSubstrateSessionCheckout(app, new SubstrateSessionCheckoutStore(db), issuer);
    registerSubstrateSessionBoot(app, {
      issuer, capabilitySecret: router.capabilitySecret, store: boot,
      async launch(binding) {
        const [run, opening] = await Promise.all([runs.get(binding.sessionId), store.getSession(binding.taskId)]);
        if (!run || opening?.id !== binding.sessionId || run.progress.actorUid !== binding.actorUid) return;
        const [selected, inputRevision, task] = await Promise.all([
          model.active({ ...run.actor, uid: binding.actorUid }),
          idle.inputRevision({ taskId: opening.taskId, sessionId: opening.id, openedAt: opening.createdAt, gitlabUserId: binding.gitlabUserId }),
          store.getTask(opening.taskId),
        ]);
        if (selected?.bootId !== binding.bootId || inputRevision === undefined || !task) return;
        if (task.agent === "addon-agy") {
          if (!agy || opening.agent !== task.agent || selected.agentAddon !== task.agent ||
              !await sessionPackLease(db, { ...run.actor, uid: binding.actorUid }, agy)) return;
          return { origin: reviewOrigin, agentAddon: task.agent, model: selected.model, inputRevision,
            ...(providerResolvedFromTask(task)?.gateway === "agy-native-oauth" ? { agyOAuth: true as const } : {}) };
        }
        if (task.agent !== "codex" || opening.agent !== task.agent || selected.agentAddon) return;
        const instructions = await sessionInstructions(store, task);
        const glab = config.glabProxyKey && task.project.id === review.project.id
          ? glabClientConfigForOrigin(
              config.gitlabOrigin,
              reviewOrigin,
              issueGlabProxyGrant({
                kind: "session",
                taskId: task.id,
                projectId: task.project.id,
                projectPath: task.project.pathWithNamespace,
                ...(task.mergeRequest?.sourceProject ? {
                  sourceProjectId: task.mergeRequest.sourceProject.id,
                  sourceProjectPath: task.mergeRequest.sourceProject.pathWithNamespace,
                } : {}),
                allowCurrentProjectWrite: true,
                gitlabUserId: binding.gitlabUserId,
                sessionId: binding.sessionId,
                actorUid: binding.actorUid,
              }, config.glabProxyKey),
            )
          : undefined;
        return {
          origin: reviewOrigin, model: selected.model, ...(selected.effort ? { effort: selected.effort } : {}),
          inputRevision, ...(instructions ? { instructions } : {}), ...(glab ? { glab } : {}),
        };
      },
    });
  }

  async function packLease(actor: import("./review-receipt.ts").SubstrateActorIdentity) {
    const run = await db.substrateActorRun.findUnique({
      where: { actorUid_historyKey: { actorUid: actor.uid, historyKey: "" } },
      select: { taskId: true, sessionId: true },
    });
    if (!run?.sessionId) return;
    const task = await store.getTask(run.taskId);
    const route = task?.agent === "addon-agy" ? agy : task && secondary.get(task.project.id);
    if (!task || !route || !sessions.acceptsTask(task)) return;
    return sessionPackLease(db, actor, route);
  }
  async function agyBinding(actor: import("./review-receipt.ts").SubstrateActorIdentity) {
    if (!agy) return;
    const [lease, selected] = await Promise.all([sessionPackLease(db, actor, agy), model.active(actor)]);
    if (lease && selected?.agentAddon === "addon-agy" && selected.sessionId === lease.sessionId &&
        selected.taskId === lease.taskId && selected.gitlabUserId === lease.gitlabUserId && selected.targetSha === lease.headSha) {
      return selected;
    }
  }
  return { sessions, register, issuer, readEndpoint: router.readEndpoint,
    agyBinding: agy ? agyBinding : undefined, packLease: secondary.size || agy ? packLease : undefined };
}
