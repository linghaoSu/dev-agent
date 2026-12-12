import { mkdtemp, rm } from "node:fs/promises";
import { GitLabClient } from "../../packages/gitlab/src/index.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { assertCredentialScopeConfig } from "../../apps/server/src/credential-injection.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { createCredentialAttributionResolver, createCredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { createLaunchRunnerSupport, launchRouteConfig } from "../../apps/server/src/launch-runner-support.ts";
import { authorizeAxSessionModel } from "../../apps/server/src/http/route-access.ts";
import type { ModelUpstream } from "../../apps/server/src/outbound-http.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { createTaskPersistence } from "../../apps/server/src/store-factory.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import { startNormalSessionProof } from "./application.mts";
import { normalSessionOpenNote, seedFixtureGitLabAuth, type createFixtureGitLabCredentials } from "./gitlab-auth.mts";
import { seedNormalSessionReview } from "./review-seed.mts";

interface FixtureServices {
  config: AppConfig;
  credentials: ReturnType<typeof createFixtureGitLabCredentials>;
  configFile: string;
  issuer: string;
  targetSha: string;
  modelFetch(bearer: string): ModelUpstream["fetch"];
  stage(name: string): void;
  observeAttachFailure(error: unknown): void;
}

export async function startFixtureServices(input: FixtureServices) {
  if (process.env.GITHUB_ACTIONS !== "true" || !process.env.SMOKE_NONCE) throw new Error("Hosted Session fixture only");
  const database = URL.parse(input.config.databaseUrl ?? "");
  if (database?.protocol !== "postgresql:" || database.hostname !== "127.0.0.1" || input.config.runnerBackend !== "docker" ||
      input.config.axProjects?.length ||
      new URL(input.config.publicBaseUrl).origin !== "https://proof.intake.session.ci.example.invalid") {
    throw new Error("The Session proof requires its isolated database, TLS origin and runtime config");
  }
  input.stage("open-fixture-persistence");
  const credentialsRoot = await mkdtemp("/tmp/substrate-session-proof-");
  const { prisma, store } = await createTaskPersistence(input.config);
  const queue = createTaskQueue(undefined);
  let close: Promise<void> | undefined;
  const closePersistence = () => close ??= Promise.all([
    queue.close(), prisma.$disconnect(), rm(credentialsRoot, { recursive: true, force: true }),
  ]).then(() => undefined);
  try {
    input.stage("seed-gitlab-oauth");
    const login = await seedFixtureGitLabAuth(store, { ...input.config, credentialsRoot, credentialsRootHost: credentialsRoot }, input.credentials);
    const { config, userAuth } = login;
    assertCredentialScopeConfig(config);
    input.stage("seed-native-review-and-credential");
    const seeded = await seedNormalSessionReview({ store, db: prisma, credentialsRoot, targetSha: input.targetSha, gitlabOrigin: config.gitlabUrl });
    input.stage("assemble-session-services");
    const gitlab = new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken });
    const runner = Object.assign(createAgentRunner("docker"), {
      async startInteractive() { throw new Error("Native Session escaped to the legacy runner"); },
    });
    const credentialGate = { config, store, gitlab, cache: createCredentialResolverCache() };
    const runnerSupport = createLaunchRunnerSupport({ store, routeConfig: () => launchRouteConfig(config),
      handlers: () => { throw new Error("The native Session proof cannot admit a legacy AX task"); },
      consoleSessions: () => userAuth.enabled });
    const tokens = createProxyTaskTokenService(store, { authorizeAxSession: authorizeAxSessionModel(store, userAuth) });
    const credentialDelivery = createCopilotCredentialDelivery({ tokens, config });
    const credentialDeliveries = createCredentialDeliveryRegistry([credentialDelivery, createCodexNativeOAuthCredentialDelivery({ tokens, config })]);
    const sessions = new SessionManager(store, config, runner, undefined,
      createCredentialAttributionResolver(credentialGate), createCredentialScopeGateRunner(credentialGate),
      credentialDelivery, undefined, credentialDeliveries);
    const realAttach = sessions.attach.bind(sessions);
    sessions.attach = async (...args) => {
      try { await realAttach(...args); }
      catch (error) { input.observeAttachFailure(error); throw error; }
    };
    const app = await startNormalSessionProof({ config, store, queue, runner, sessions, userAuth, gitlabClient: gitlab,
      gitlabBot: gitlab, launchGate: createTaskLaunchGate({ ...credentialGate, runnerSupport }),
      proxyTaskTokens: tokens, credentialDelivery, credentialCache: credentialGate.cache,
      nativeCodexRefreshDb: prisma, modelUpstream: { fetch: input.modelFetch(seeded.bearer), redactionSecrets: [seeded.bearer] },
    }, { configFile: input.configFile, issuer: input.issuer, gitlabBaseUrl: config.gitlabUrl, db: prisma, gitlab,
      onCleanupError() { console.error("Synthetic Session Actor cleanup failed"); } }, input.stage);
    return { app, prisma, store, task: seeded.task, close: async () => {
      try { await app.close(); } finally { await closePersistence(); }
    }, openingEvidence: {
      app, store, taskId: seeded.task.id, origin: config.publicBaseUrl, ownerId: login.ownerId,
      ownerCookie: login.ownerCookie, otherCookie: login.otherCookie, webhookHeader: login.webhookHeader,
      openNote: normalSessionOpenNote(input.credentials, input.targetSha, "owner"),
      otherOpenNote: normalSessionOpenNote(input.credentials, input.targetSha, "other"),
    } };
  } catch (error) { await closePersistence(); throw error; }
}
