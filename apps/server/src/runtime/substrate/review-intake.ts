import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PrismaClient } from "@prisma/client";
import { projectToolLimit } from "../../../../../docker/substrate-review/project-tool-socket.ts";
import type { ProjectToolRuntime } from "../project-tool-runtime.ts";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { createTaskRedactor } from "@ci-agent/shared";
import type { GlabClientConfig } from "../../glab-proxy-grant.ts";
import { browserBundleBodyLimit, browserRecordingLimit } from "./browser-artifacts.ts";
import { nativePreviewNonceHeader, registerNativePlaywrightPreviewIntake } from "./browser-preview-intake.ts";
import { createNativePlaywrightPreview, type NativePlaywrightPreview } from "./browser-preview.ts";
import { registerTestIpIntake, type TestIpConfig } from "./test-ip-intake.ts";
import { createTestEgressRequests } from "./test-egress-requests.ts";
import { isManagerPublicKey } from "./review-manager-proof.ts";
import {
  activityRequest, isImplementationOutputKind, substrateGitCandidateBodyLimit, substrateGitCandidateReceipt, substrateReviewResult, substrateRunId, type SubstrateActorIdentity, SubstrateReviewReceipts,
  type SubstrateReviewResult, type ReadReviewEnvironment, type AdditionalReviewProject,
} from "./review-receipt.ts";

export const SUBSTRATE_REVIEW_AUDIENCE = "dev-agent-substrate-run-v1";
export const REVIEW_EPOCH_PREFIX = SUBSTRATE_REVIEW_AUDIENCE + "/";
const ROUTE = "/internal/substrate/runs/:runId";
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const actorUid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The fixed JWKS path and custom claim are part of the Substrate Actor JWT contract. */
export function substrateActorKeySet(issuer: string) {
  const origin = URL.parse(issuer);
  if (!origin || origin.protocol !== "https:" || issuer !== origin.origin) {
    throw new Error("Substrate Actor JWT issuer must be an HTTPS origin");
  }
  return createRemoteJWKSet(new URL("/openid/v1/jwks", origin), { timeoutDuration: 2500 });
}

export function substrateActorVerifier(issuer: string, key?: JWTVerifyGetKey, audience = SUBSTRATE_REVIEW_AUDIENCE) {
  const remote = substrateActorKeySet(issuer);
  const keys = key ?? remote;
  const verify = (token: string) => jwtVerify(token, keys, {
    issuer, audience, algorithms: ["ES256", "RS256"], typ: "JWT",
    requiredClaims: ["sub", "exp", "nbf", "iat"], maxTokenAge: 3600,
  });
  return async (token: string, response?: FastifyReply["raw"]): Promise<SubstrateActorIdentity | undefined> => {
    try {
      // jose checks iat after signature, issuer, audience, nbf and exp. Leave the
      // original validity window intact and reserve time for the 5s HTTP client.
      const latest = Date.now() + 4500;
      const { payload } = await verify(token).catch(async (error: unknown) => {
        if (!(error instanceof errors.JWTClaimValidationFailed) || error.claim !== "iat" ||
          error.reason !== "check_failed") throw error;
        const iat = error.payload.iat;
        if (typeof iat !== "number" || !Number.isSafeInteger(iat) || iat * 1000 > latest || response?.destroyed) throw error;
        const waitMs = iat * 1000 - Date.now();
        if (waitMs > 4500) throw error;
        // The clock can reach iat between jose's check and this continuation.
        if (waitMs <= 0) return verify(token);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response?.once("close", cancel);
        try {
          await delay(waitMs, undefined, { signal: controller.signal });
          return await verify(token);
        } finally {
          response?.off("close", cancel);
        }
      });
      if (response?.destroyed) return undefined;
      const claim = payload["actor.ate.dev"];
      if (typeof claim !== "object" || claim === null || "worker-for-actor.ate.dev" in payload) return undefined;
      const { atespace, actorName, actorUID } = claim as Record<string, unknown>;
      if (typeof atespace !== "string" || !dnsLabel.test(atespace) || typeof actorName !== "string" || !dnsLabel.test(actorName)
        || typeof actorUID !== "string" || !actorUid.test(actorUID) || payload.sub !== `actor/${atespace}/${actorName}`) return undefined;
      const identity = { atespace, name: actorName, uid: actorUID };
      if (audience !== SUBSTRATE_REVIEW_AUDIENCE || !Array.isArray(payload.aud)) return identity;
      const scopes = payload.aud.filter(value => value.startsWith(REVIEW_EPOCH_PREFIX));
      if (!scopes.length) return identity;
      const epoch = substrateRunId.safeParse(scopes[0]!.slice(REVIEW_EPOCH_PREFIX.length));
      return scopes.length === 1 && epoch.success ? { ...identity, epoch: epoch.data } : undefined;
    } catch {
      return undefined;
    }
  };
}

const GLAB_GRANT_PATTERN = /ci-agent-glab-[A-Za-z0-9._-]+/g;

function scrubGlabGrant(value: string): string {
  return value.replace(GLAB_GRANT_PATTERN, "[REDACTED]");
}

function sanitizeResult(result: SubstrateReviewResult, token: string): SubstrateReviewResult {
  if (result.status === "failed") return result;
  const redactor = createTaskRedactor({ secrets: [token] });
  const scrub = (value: string) => scrubGlabGrant(redactor.redact(value));
  if (result.status === "planned" || result.status === "answered") return { ...result, markdown: scrub(result.markdown) };
  if (result.status === "view-round-completed") return { ...result, answer: scrub(result.answer) };
  if (result.status === "explained") return { ...result, explanation: scrub(result.explanation) };
  if (result.status === "profile-draft" || result.status === "profile-harvest") return { ...result, draft: scrub(result.draft) };
  const redact = (value: string | undefined) => value === undefined ? undefined : scrub(value);
  const { changeSummary, comments, resolvedDiscussions } = result.review;
  return { ...result, review: {
    ...(changeSummary === undefined ? {} : { changeSummary: redact(changeSummary) }),
    ...(resolvedDiscussions === undefined ? {} : {
      resolvedDiscussions: resolvedDiscussions.flatMap(({ discussionId, evidence }) =>
        scrub(discussionId) === discussionId ? [{ discussionId, evidence: scrub(evidence) }] : []),
    }),
    comments: comments.map(({ line, ...text }) => ({
      ...Object.fromEntries(Object.entries(text).map(([key, value]) => [key, redact(value)])),
      body: scrub(text.body), ...(line === undefined ? {} : { line }),
    })),
  } };
}

export function registerSubstrateReviewIntake(app: FastifyInstance, receipts: Pick<SubstrateReviewReceipts, "input" | "bindManagerKey" | "recordResult">
  & Partial<Pick<SubstrateReviewReceipts, "recordGitCandidate" | "recordBrowserArtifacts" | "authorizeBrowserRecording" | "browserSeal" | "taskEnvironment" | "mrWorkspace" | "recordActivity" | "projectToolBinding">>,
  verify: ReturnType<typeof substrateActorVerifier>, browserPreview?: NativePlaywrightPreview,
  readEnvironment?: ReadReviewEnvironment, secrets: (string | undefined)[] = [],
  glabConfigForRun?: (runId: string, actor: SubstrateActorIdentity) => Promise<GlabClientConfig | undefined>,
  tools?: Pick<ProjectToolRuntime, "enabled" | "run">): void {
  function cleanCommands(message: { activity?: { steps: { command?: string; output?: string }[] } }, token: string) {
    const redactor = createTaskRedactor({ secrets: [token, ...secrets] });
    for (const step of message.activity?.steps ?? []) {
      if (step.command) step.command = scrubGlabGrant(redactor.redact(step.command));
      if (step.output) step.output = scrubGlabGrant(redactor.redact(step.output));
    }
  }
  if (browserPreview) registerNativePlaywrightPreviewIntake(app, browserPreview, verify);
  async function authenticate(authorization: string | undefined, reply: FastifyReply) {
    const token = authorization && /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(authorization)?.[1];
    const actor = token ? await verify(token, reply.raw) : undefined;
    return actor && token ? { actor, token } : undefined;
  }
  void app.register(async route => {
    route.removeContentTypeParser("application/json");
    route.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    route.setErrorHandler((error, _request, reply) => {
      // Invalid JSON errors can include a fragment of the request body.
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: "Substrate review request failed" });
    });
    const authorizeRecording = receipts.authorizeBrowserRecording?.bind(receipts);
    const readInput = async (request: FastifyRequest<{ Params: { runId?: string } }>, reply: FastifyReply) => {
      const identity = await authenticate(request.headers.authorization, reply);
      if (!identity) return reply.code(401).send();
      const runId = substrateRunId.optional().safeParse(request.params.runId);
      if (!runId.success) return reply.code(404).send();
      const input = tools ? await receipts.input(identity.actor, runId.data, (id, owner) => tools.enabled(id, owner, "substrate"))
        : await receipts.input(identity.actor, runId.data);
      if (!input) return reply.code(404).send();
      const glab = glabConfigForRun ? await glabConfigForRun(input.runId, identity.actor).catch(() => undefined) : undefined;
      return reply.header("cache-control", "no-store").send({ ...input, ...(glab ? { glab } : {}), supportsFailureStage: true,
        ...((input.outputKind === "view-round" || input.outputKind === "view-explanation") && { supportsReviewModelFailure: true }),
        ...(input.outputKind === "approved-mr-implementation" && receipts.mrWorkspace && { supportsMrRecovery: true }),
        ...(isImplementationOutputKind(input.outputKind) && { supportsFinalAnswerFailure: true, finalAnswerDeclineReasonVersion: 1 }),
        ...(authorizeRecording && input.browserArtifactsVersion === 1 && {
          ...(receipts.recordActivity && input.supportsLiveReviewActivity && input.outputKind === undefined && input.workspaceKind === undefined && { supportsReviewPreparation: true }),
          ...(receipts.browserSeal && input.outputKind === "approved-issue-implementation" && { supportsBrowserSeal: true }),
          supportsBrowserRecording: true, supportsBrowserOperationScreenshots: true, supportsBrowserTestResources: true,
        }) });
    };
    route.get<{ Params: { runId?: string } }>("/internal/substrate/run/input", readInput);
    route.get<{ Params: { runId?: string } }>(`${ROUTE}/input`, readInput);
    route.put<{ Params: { runId: string } }>(`${ROUTE}/manager-key`, { bodyLimit: 1024 }, async (request, reply) => {
      const identity = await authenticate(request.headers.authorization, reply);
      if (!identity) return reply.code(401).send();
      const runId = substrateRunId.safeParse(request.params.runId);
      if (!runId.success) return reply.code(404).send();
      const body = jsonBody(request.body);
      const key = body && typeof body === "object" && "publicKey" in body ? body.publicKey : undefined;
      if (typeof key !== "string" || !isManagerPublicKey(key)) return reply.code(400).send();
      const revision = body && typeof body === "object" && "projectEnvironmentRevision" in body ? body.projectEnvironmentRevision : undefined;
      if (revision !== undefined && typeof revision !== "string") return reply.code(400).send();
      const disposition = revision === undefined
        ? await receipts.bindManagerKey(runId.data, identity.actor, key)
        : await receipts.bindManagerKey(runId.data, identity.actor, key, revision);
      if (disposition === "accepted" && browserPreview) {
        const nonce = await browserPreview.nonceFor(runId.data, identity.actor).catch(() => undefined);
        if (nonce) reply.header("cache-control", "no-store").header(nativePreviewNonceHeader, nonce);
      }
      return reply.code(disposition === "accepted" ? 204 : disposition === "conflict" ? 409 : 404).send();
    });
    const stillAuthenticated = (identity: { token: string; actor: SubstrateActorIdentity }, reply: FastifyReply) => async () => {
      const current = await verify(identity.token, reply.raw);
      const { actor } = identity;
      return current?.uid === actor.uid && current.name === actor.name && current.atespace === actor.atespace && current.epoch === actor.epoch;
    };
    const mrWorkspace = receipts.mrWorkspace?.bind(receipts);
    if (mrWorkspace) route.post<{ Params: { runId: string } }>(ROUTE + "/mr-workspace",
      { bodyLimit: 13 * 1024 * 1024, logLevel: "silent" }, async (request, reply) => {
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const id = substrateRunId.safeParse(request.params.runId);
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (!id.success || typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const result = await mrWorkspace(id.data, identity.actor, { rawBody: request.body, signature }, stillAuthenticated(identity, reply));
        if (!result || reply.raw.destroyed) return reply.code(404).send();
        return reply.header("cache-control", "no-store").send(result);
      });
    const taskEnvironment = receipts.taskEnvironment?.bind(receipts);
    const projectToolBinding = receipts.projectToolBinding?.bind(receipts);
    if (tools && projectToolBinding) route.post<{ Params: { runId: string } }>(ROUTE + "/project-tools",
      { bodyLimit: projectToolLimit + 512, logLevel: "silent" }, async (request, reply) => {
        reply.header("cache-control", "no-store");
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const id = substrateRunId.safeParse(request.params.runId);
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (!id.success || typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const binding = await projectToolBinding(id.data, identity.actor, { rawBody: request.body, signature });
        if (!binding || reply.raw.destroyed) return reply.code(403).send();
        const controller = new AbortController();
        reply.raw.once("close", () => controller.abort());
        const result = await tools.run(binding.taskId, binding.owner, "substrate", binding.command,
          AbortSignal.any([controller.signal, AbortSignal.timeout(280_000)]), binding.nonce);
        if (!result || !await stillAuthenticated(identity, reply)()) return reply.code(403).send();
        return reply.send(result);
      });
    if (readEnvironment && taskEnvironment) route.post<{ Params: { runId: string } }>(ROUTE + "/task-env",
      { bodyLimit: 512, logLevel: "silent" }, async (request, reply) => {
        reply.header("cache-control", "no-store");
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (!runId.success || typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const response = await taskEnvironment(runId.data, identity.actor, { rawBody: request.body, signature },
          readEnvironment, stillAuthenticated(identity, reply));
        if (!response || reply.raw.destroyed) return reply.code(403).send();
        return reply.send(response);
      });
    const mediaStatus = { accepted: 204, conflict: 409, invalid: 400, unverified: 403, missing: 404, storage: 507 };
    const seal = receipts.browserSeal?.bind(receipts);
    if (seal) route.put<{ Params: { runId: string } }>(`${ROUTE}/browser-seal`,
      { bodyLimit: 512, logLevel: "silent" }, async (request, reply) => {
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const disposition = await seal(runId.data, identity.actor, { rawBody: request.body, signature }, stillAuthenticated(identity, reply));
        if (typeof disposition !== "number") return reply.code(mediaStatus[disposition]).send();
        if (!disposition) return reply.code(204).send();
        return reply.header("cache-control", "no-store").header("x-dev-agent-browser-seal-ms", String(disposition)).code(202).send();
      });
    if (authorizeRecording) void route.register(async media => {
      media.addContentTypeParser("video/webm", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
      type Receive = NonNullable<Awaited<ReturnType<typeof authorizeRecording>>>;
      const authorized = new WeakMap<FastifyRequest, (body: Buffer) => ReturnType<Receive>>();
      let inflight = 0;
      media.put<{ Params: { runId: string } }>(`${ROUTE}/browser-recording`, {
        bodyLimit: browserRecordingLimit,
        async onRequest(request, reply) {
          if (Number(request.headers["content-length"]) > browserRecordingLimit) return reply.code(413).send();
          if (request.headers["content-type"] !== "video/webm") return reply.code(415).send();
          const identity = await authenticate(request.headers.authorization, reply);
          if (!identity) return reply.code(401).send();
          const runId = substrateRunId.safeParse(request.params.runId);
          if (!runId.success) return reply.code(404).send();
          const signature = request.headers["x-dev-agent-manager-signature"];
          if (typeof signature !== "string" || !/^[a-zA-Z0-9_-]{86}$/.test(signature)) return reply.code(403).send();
          const receive = await authorizeRecording(runId.data, identity.actor);
          if (!receive) return reply.code(404).send();
          if (inflight >= 4) return reply.code(503).send();
          if (reply.raw.destroyed) return;
          ++inflight;
          reply.raw.once("close", () => { --inflight; });
          authorized.set(request, rawBody => receive({ rawBody, signature }, stillAuthenticated(identity, reply)));
        },
      }, async (request, reply) => {
        const receive = authorized.get(request);
        if (!receive || !Buffer.isBuffer(request.body)) return reply.code(400).send();
        return reply.code(mediaStatus[await receive(request.body)]).send();
      });
    });
    const recordArtifacts = receipts.recordBrowserArtifacts?.bind(receipts);
    if (recordArtifacts) route.put<{ Params: { runId: string } }>(`${ROUTE}/browser-artifacts`,
      { bodyLimit: browserBundleBodyLimit }, async (request, reply) => {
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const disposition = await recordArtifacts(runId.data, identity.actor, { rawBody: request.body, signature }, stillAuthenticated(identity, reply));
        return reply.code(mediaStatus[disposition]).send();
      });
    const recordCandidate = receipts.recordGitCandidate?.bind(receipts);
    if (recordCandidate) route.put<{ Params: { runId: string } }>(`${ROUTE}/git-candidate`,
      { bodyLimit: substrateGitCandidateBodyLimit }, async (request, reply) => {
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const value = substrateGitCandidateReceipt.safeParse(jsonBody(request.body));
        if (!value.success) return reply.code(400).send();
        const disposition = await recordCandidate(runId.data, identity.actor, value.data, { rawBody: request.body, signature });
        return reply.code(disposition === "accepted" ? 204 : disposition === "conflict" ? 409
          : disposition === "invalid" ? 400 : disposition === "unverified" ? 403 : 404).send();
      });
    const recordActivity = receipts.recordActivity?.bind(receipts);
    if (recordActivity) route.post<{ Params: { runId: string } }>(ROUTE + "/activity",
      { bodyLimit: 192 * 1024, logLevel: "silent" }, async (request, reply) => {
        const identity = await authenticate(request.headers.authorization, reply);
        if (!identity) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
        const data = activityRequest.safeParse(jsonBody(request.body));
        if (!data.success) return reply.code(400).send();
        if ("activity" in data.data) cleanCommands(data.data, identity.token);
        const status = await recordActivity(runId.data, identity.actor, data.data, { rawBody: request.body, signature });
        return reply.code(status === "accepted" ? 204 : status === "unverified" ? 403 : 404).send();
      });
    route.put<{ Params: { runId: string } }>(`${ROUTE}/result`, { bodyLimit: 512 * 1024, logLevel: "silent" }, async (request, reply) => {
      const identity = await authenticate(request.headers.authorization, reply);
      if (!identity) return reply.code(401).send();
      const runId = substrateRunId.safeParse(request.params.runId);
      if (!runId.success) return reply.code(404).send();
      const signature = request.headers["x-dev-agent-manager-signature"];
      if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(403).send();
      const result = substrateReviewResult.safeParse(jsonBody(request.body));
      if (!result.success) return reply.code(400).send();
      if ("activity" in result.data) cleanCommands(result.data, identity.token);
      const disposition = await receipts.recordResult(runId.data, identity.actor, sanitizeResult(result.data, identity.token),
        { rawBody: request.body, signature });
      return reply.code(disposition === "accepted" ? 204 : disposition === "conflict" ? 409 : disposition === "unverified" ? 403 : 404).send();
    });
  });
}

function jsonBody(body: unknown): unknown {
  if (!Buffer.isBuffer(body)) return undefined;
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { return undefined; }
}

/** The signed PUT and both authenticated GETs must see the same in-memory frames. */
export function createConfiguredSubstrateReviewIntake(db: PrismaClient, issuer: string,
  browserArtifactRoot: string | undefined, enablePreview: boolean, readEnvironment?: ReadReviewEnvironment, secrets: (string | undefined)[] = [],
  previewReviews: readonly AdditionalReviewProject[] = [], testIp?: TestIpConfig,
  glabConfigForRun?: (runId: string, actor: SubstrateActorIdentity) => Promise<GlabClientConfig | undefined>,
  tools?: ProjectToolRuntime) {
  const receipts = new SubstrateReviewReceipts(db, browserArtifactRoot);
  const verify = substrateActorVerifier(issuer);
  const testEgressRequests = enablePreview && testIp ? createTestEgressRequests(db, receipts, testIp) : undefined;
  const preview = enablePreview ? createNativePlaywrightPreview((runId, actor) =>
    receipts.browserPreviewBinding(runId, actor, previewReviews), testEgressRequests?.record) : undefined;
  return {
    frames: preview?.source,
    testApiDenials: preview?.testApiDenials,
    testEgressRequests,
    register(app: FastifyInstance) {
      registerSubstrateReviewIntake(app, receipts, verify, preview, readEnvironment, secrets, glabConfigForRun, tools);
      if (testIp && enablePreview) registerTestIpIntake(app, db, verify, testIp, secrets);
    },
  };
}
