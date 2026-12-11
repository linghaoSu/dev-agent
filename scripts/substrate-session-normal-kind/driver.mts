import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { loadConfig } from "../../apps/server/src/config.ts";
import { verifyNormalSessionOpening } from "./application.mts";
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
  let stage = "synthetic-gitlab";
  try {
    await fake.listen({ host: "0.0.0.0", port: 7070 });
    stage = "normal-application";
    services = await startFixtureServices({ config, configFile: boundRecipe, credentials, issuer, targetSha,
      modelFetch: bearer => model.boundFetch(bearer) });
    await services.app.listen({ host: "0.0.0.0", port: 8787 });
    stage = "normal-opening-and-owner-gate";
    const opening = await verifyNormalSessionOpening(services.openingEvidence);
    const { ownerCookie, otherCookie } = services.openingEvidence;
    const endpoint = new URL(origin);
    foreign = new NormalSessionProofTerminal(opening.taskId, endpoint, { origin, cookie: otherCookie }, ca, endpoint.hostname);
    await foreign.waitForClose(4403, AbortSignal.any([maxRuntime, AbortSignal.timeout(15_000)]));
    terminal = new NormalSessionProofTerminal(opening.taskId, endpoint, { origin, cookie: ownerCookie }, ca, endpoint.hostname);
    stage = "normal-terminal-and-model";
    await completeFixtureConsent(terminal, maxRuntime);
    await submitFixtureMessage(terminal, maxRuntime);
    while (!model.evidence.childSeen || !model.evidence.titleCalls) await delay(250, undefined, { signal: maxRuntime });
    model.releaseChild();
    while (!(await terminal.visible()).includes("Session proof reply from synthetic upstream")) {
      await delay(250, undefined, { signal: maxRuntime });
    }
    stage = "normal-proxy-warning-and-input";
    await armFixtureWarning(services.prisma, opening, maxRuntime);
    await verifyWarningAndAcceptedInput(terminal, maxRuntime);
    assert.equal((await services.store.getSession(opening.taskId))?.status, "OPEN");
    stage = "normal-owner-close";
    const closed = await services.app.inject({ method: "POST", url: `/api/tasks/${opening.taskId}/session/close`,
      headers: { origin, cookie: ownerCookie }, payload: { sessionId: opening.id } });
    assert.equal(closed.statusCode, 200);
    assert.equal((await services.store.getSession(opening.taskId))?.status, "CLOSED");
    await writeFile("/proof/substrate-session-normal-kind.json", JSON.stringify({
      normalOpening: true, signedAlias: true, foreignDenied: true, terminal: true, model: model.evidence,
      proxyPing: terminal.pings > 0, confirmedIdleWarning: true, warningResetByAcceptedInput: true, ownerClosed: true,
    }, null, 2), { mode: 0o600 });
  } catch (error) {
    // The fixture never logs terminal bytes, HTTP bodies, or credential-bearing request headers.
    console.error("Normal Session proof failed", { stage, model: model.evidence, closed: terminal?.closed, pings: terminal?.pings,
      assertion: error instanceof assert.AssertionError, timeout: maxRuntime.aborted });
    process.exitCode = 1;
  } finally {
    terminal?.dispose();
    foreign?.dispose();
    await Promise.all([services?.close(), fake.close()]);
  }
}

await prove();
