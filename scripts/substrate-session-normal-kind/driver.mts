import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { loadConfig } from "../../apps/server/src/config.ts";
import { readSubstrateDeploymentConfig } from "../../apps/server/src/runtime/substrate/review-config.ts";
import { SubstrateControlClient, SubstrateControlError } from "../../packages/runner/src/substrate/control.ts";
import { openFixtureActivity } from "./activity.mts";
import { verifyNormalSessionOpening } from "./application.mts";
import { readColdResume } from "./cold-recovery.mts";
import { armFixtureWarning } from "./clock.mts";
import { createFixtureGitLabApi, createFixtureGitLabCredentials } from "./gitlab-auth.mts";
import { serveGitFixture } from "./git-fixture.mjs";
import { completeFixtureConsent, submitFixtureMessage, verifyWarningAndAcceptedInput } from "./interactive.mts";
import { fixtureModel } from "./model.mts";
import { startFixtureServices } from "./services.mts";
import { NormalSessionProofTerminal } from "./terminal.mts";

const origin = "https://proof.intake.session.ci.example.invalid";
const issuer = "https://idp.ate-system.svc";
const boundRecipe = "/run/session-proof-config/runtime.json";

const startupReasons = new Set([
  "Could not load Substrate deployment configuration", "Substrate Session router credentials could not be loaded",
  "Could not initialize Substrate runtime control client", "Substrate review requires distinct digest-pinned images",
  "Substrate Session requires durable GitLab model authorization", "Substrate Session requires the owned Task Store",
  "Could not seed the completed synthetic review", "The Session proof requires its isolated database, TLS origin and runtime config",
]);
const controlCalls = new Set(["GetActorTemplate", "CreateActorTemplate", "CreateActor", "GetActor", "CreateActorEgressPolicy", "GetActorEgressPolicy", "ResumeActor"]);

function failureDetails(error: unknown) {
  if (!(error instanceof Error)) return {};
  const errorCode = (error as Error & { code?: string }).code;
  const frames = Array.from(error.stack?.matchAll(/\/source\/(?:apps\/server\/src|scripts\/substrate-session-normal-kind)\/[\w./-]+\.[cm]?ts:\d+/gu) ?? [], found => found[0]);
  return {
    reason: startupReasons.has(error.message) ? error.message : undefined,
    errorType: /^[A-Z]\w{1,60}$/u.test(error.name) ? error.name : "unknown",
    errorCode: typeof errorCode === "string" && /^[A-Z][A-Z0-9_]{1,30}$/u.test(errorCode) ? errorCode : undefined,
    control: error instanceof SubstrateControlError && controlCalls.has(error.method)
      ? { method: error.method, code: error.code } : undefined,
    frames: frames.slice(0, 5),
  };
}

async function verifyFixtureControl(signal: AbortSignal) {
  const { cleanup: { atespace, ...connection } } = await readSubstrateDeploymentConfig(boundRecipe);
  assert.equal(atespace, "ci-agent-smoke");
  const control = new SubstrateControlClient({ ...connection, rpcTimeoutMs: 10_000 });
  try {
    assert.equal(await control.getActorTemplate({ atespace, name: "ci-session-proof-absent" }, signal), undefined);
  } finally { control.close(); }
}

async function prove() {
  const maxRuntime = AbortSignal.timeout(230_000);
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const credentials = createFixtureGitLabCredentials();
  const basic = Buffer.from(`Basic ${(await readFile("/run/session-proof-git/authorization", "utf8")).trim()}`);
  const model = fixtureModel();
  const fake = Fastify({ logger: false });
  const targetSha = serveGitFixture(fake, async (authorization: string | undefined) => {
    const actual = Buffer.from(authorization ?? "");
    return actual.length === basic.length && timingSafeEqual(actual, basic);
  });
  const gitlabApi = createFixtureGitLabApi(credentials, targetSha);
  fake.route({ method: ["GET", "POST"], url: "/api/v4/*", handler(request, reply) {
    reply.hijack();
    if (!gitlabApi(request.raw, reply.raw)) reply.raw.writeHead(404).end();
  } });
  const config = loadConfig(process.env);
  const ca = await readFile("/run/session-proof-trust/ca.pem");
  let services: Awaited<ReturnType<typeof startFixtureServices>> | undefined;
  let terminal: NormalSessionProofTerminal | undefined;
  let foreign: NormalSessionProofTerminal | undefined;
  let activity: Awaited<ReturnType<typeof openFixtureActivity>> | undefined;
  let attachFailure: ReturnType<typeof failureDetails> | undefined;
  let sessionId: string | undefined;
  let stage = "synthetic-gitlab";
  try {
    await fake.listen({ host: "0.0.0.0", port: 7070 });
    stage = "authenticated-control-preflight";
    await verifyFixtureControl(maxRuntime);
    console.log("Isolated Substrate Control template read succeeded");
    stage = "normal-application";
    services = await startFixtureServices({ config, configFile: boundRecipe, credentials, issuer, targetSha,
      modelFetch: bearer => model.boundFetch(bearer), stage: name => { stage = name; },
      observeAttachFailure: error => { attachFailure = failureDetails(error); } });
    stage = "listen-server-app";
    await services.app.listen({ host: "0.0.0.0", port: 8787 });
    stage = "normal-opening-and-owner-gate";
    const opening = await verifyNormalSessionOpening(services.openingEvidence);
    sessionId = opening.id;
    const { ownerCookie, otherCookie } = services.openingEvidence;
    const endpoint = new URL(origin);
    foreign = new NormalSessionProofTerminal(opening.taskId, endpoint, { origin, cookie: otherCookie }, ca, endpoint.hostname);
    await foreign.waitForClose(4403, AbortSignal.any([maxRuntime, AbortSignal.timeout(15_000)]));
    terminal = new NormalSessionProofTerminal(opening.taskId, endpoint, { origin, cookie: ownerCookie }, ca, endpoint.hostname);
    stage = "normal-terminal-and-model";
    const recoverySignal = AbortSignal.any([maxRuntime, AbortSignal.timeout(85_000)]);
    const [coldResumeReusedActorAndWorker] = await Promise.all([
      readColdResume(services, opening, boundRecipe, recoverySignal, async () => {
        const observer = new NormalSessionProofTerminal(opening.taskId, endpoint, { origin, cookie: ownerCookie }, ca, endpoint.hostname, false);
        try { await observer.waitForReady(recoverySignal); }
        finally { observer.dispose(); }
      }),
      completeFixtureConsent(terminal, recoverySignal),
    ]);
    activity = await openFixtureActivity(services, opening, boundRecipe);
    await submitFixtureMessage(terminal, maxRuntime);
    while (!model.evidence.childSeen || !model.evidence.titleCalls) await delay(250, undefined, { signal: maxRuntime });
    stage = "normal-child-confirmed-active";
    const active = await activity.waitFor(state => state.main === "idle" && state.descendants === "active" && !state.pendingInput,
      AbortSignal.any([maxRuntime, AbortSignal.timeout(85_000)]));
    model.releaseChild();
    while (!(await terminal.visible()).includes("Session proof reply from synthetic upstream")) {
      await delay(250, undefined, { signal: maxRuntime });
    }
    stage = "normal-child-confirmed-idle";
    await activity.waitFor(state => state.sequence > active.sequence && state.inputRevision >= active.inputRevision &&
      state.main === "idle" && state.descendants === "idle" && !state.pendingInput, maxRuntime);
    stage = "normal-idle-arm";
    await armFixtureWarning(services.prisma, opening, maxRuntime);
    stage = "normal-proxy-warning-and-input";
    await verifyWarningAndAcceptedInput(terminal, maxRuntime);
    assert.equal((await services.store.getSession(opening.taskId))?.status, "OPEN");
    stage = "normal-owner-close";
    const closed = await services.app.inject({ method: "POST", url: `/api/tasks/${opening.taskId}/session/close`,
      headers: { origin, cookie: ownerCookie }, payload: { sessionId: opening.id } });
    assert.equal(closed.statusCode, 200);
    assert.equal((await services.store.getSession(opening.taskId))?.status, "CLOSED");
    await writeFile("/proof/substrate-session-normal-kind.json", JSON.stringify({
      coldResumeReusedActorAndWorker, normalOpening: true, signedAlias: true, foreignDenied: true, terminal: true, model: model.evidence, separateModelLanes: true,
      childObservedActiveThenIdle: true, proxyPing: terminal.pings > 0, confirmedIdleWarning: true,
      warningResetByAcceptedInput: true, ownerClosed: true,
    }, null, 2), { mode: 0o600 });
  } catch (error) {
    // The fixture never logs terminal bytes, HTTP bodies, or credential-bearing request headers.
    const run = sessionId && await services?.prisma.substrateActorRun.findUnique({ where: { sessionId },
      select: { state: true, actorUid: true, policyUid: true, sessionBootId: true } }).catch(() => undefined);
    console.error("Normal Session proof failed", { stage, model: model.evidence, closed: terminal?.closed, pings: terminal?.pings,
      assertion: error instanceof assert.AssertionError, timeout: maxRuntime.aborted, ...failureDetails(error), attachFailure,
      activity: activity?.last,
      run: run ? { state: run.state, actorBound: Boolean(run.actorUid), policyBound: Boolean(run.policyUid), bootBound: Boolean(run.sessionBootId) } : undefined });
    process.exitCode = 1;
  } finally {
    activity?.close();
    terminal?.dispose();
    foreign?.dispose();
    await Promise.all([services?.close(), fake.close()]);
  }
}

await prove();
