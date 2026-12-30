import { createHash, generateKeyPairSync, sign } from "node:crypto";
import Fastify from "fastify";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { type AuthenticatedGitLabUser, setOauthUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerPlaywrightPreviewRoutes } from "../apps/server/src/http/playwright-preview.ts";
import { createRouteAccess } from "../apps/server/src/http/route-access.ts";
import { createNativePlaywrightPreview, nativePreviewBodyLimit } from "../apps/server/src/runtime/substrate/browser-preview.ts";
import { nativePreviewNonceHeader } from "../apps/server/src/runtime/substrate/browser-preview-intake.ts";
import { registerSubstrateReviewIntake } from "../apps/server/src/runtime/substrate/review-intake.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const origin = "https://ci-agent.example";
const targetSha = "a".repeat(40);
const uid = "73d935d0-3726-4801-af6f-3feeeec8e701";
const actor = { uid, atespace: "ci", name: "issue-actor" };
// A synthetic JPEG envelope with a 2x2 baseline frame. Chromium encoding is tested separately.
const jpeg = Buffer.from("ffd8ffe000040000ffc0000b080002000201011100ffda000201ffd9", "hex");
const proofKey = generateKeyPairSync("ed25519");
const publicKey = proofKey.publicKey.export({ format: "jwk" }).x!;
const requestHeaders = { authorization: "Bearer synthetic-actor", "content-type": "application/json" };
const reporter = { "x-viewer": "7", origin, "sec-fetch-site": "same-origin" };

afterEach(() => vi.useRealTimers());

async function fixture(review = false) {
  const app = Fastify();
  const store = new InMemoryStore();
  const config = loadConfig({ PUBLIC_BASE_URL: origin });
  const task = await store.createTask({ agent: "codex",
    ...(review ? { trigger: "MR_UPDATED_REVIEW" as const, mergeRequest: { iid: 1, sourceBranch: "topic", targetBranch: "main" } }
      : { trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION" as const, issue: { iid: 1, title: "Preview example" } }),
    project: { id: 17, pathWithNamespace: "example/project" }, headSha: targetSha, payload: {} });
  const runId = task.id;
  const lease = { taskId: task.id, generation: 1, runOwner: "first-owner" };
  let binding = { ...lease, running: true, targetSha, managerKey: publicKey,
    ...(review && { testApiRequester: { projectId: task.project.id, gitlabUserId: 7 } }) };
  let active = true;
  let authenticated = true;
  let managerKeyBound = false;
  await store.updateTask(task.id, { generation: 1, runOwner: lease.runOwner, status: "RUNNING", runClaimUntil: "2100-01-01T00:00:00Z" });
  const findBinding = async (run: string, identity: typeof actor) =>
    managerKeyBound && active && run === runId && identity.uid === uid ? binding : undefined;
  const preview = createNativePlaywrightPreview(findBinding);
  registerSubstrateReviewIntake(app, {
    input: async () => undefined,
    bindManagerKey: async (run, identity, key) => {
      if (run !== runId || identity.uid !== uid) return "missing";
      if (key !== publicKey) return "conflict";
      managerKeyBound = true;
      return "accepted";
    },
    recordResult: async () => "missing",
  }, async token => token === "synthetic-actor" && authenticated ? actor : undefined, preview);
  app.addHook("onRequest", async request => {
    if (request.headers["x-viewer"]) setOauthUser(request, { id: Number(request.headers["x-viewer"]) } as AuthenticatedGitLabUser);
  });
  const { taskForUser } = createRouteAccess({ config, store, userAuth: { enabled: true,
    hasProjectAccess: async (user, projectId, level) => user.id === 7 && projectId === 17 && level === 20 } });
  registerPlaywrightPreviewRoutes(app, { config, store, framesForTask: () => undefined,
    native: { framesForTask: candidate => candidate.id === task.id ? preview.source : undefined, taskForUser } });
  onTestFinished(() => app.close());
  const parent = `/internal/substrate/runs/${runId}`;
  const frameUrl = `/api/tasks/${task.id}/playwright-preview.jpg`;
  const pageUrl = `/web/tasks/${task.id}/playwright-preview`;
  const bind = async () => app.inject({ method: "PUT", url: parent + "/manager-key", headers: requestHeaders, payload: { publicKey } });
  const auth = await bind();
  expect(auth.statusCode).toBe(204);
  const nonce = auth.headers[nativePreviewNonceHeader];
  expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(auth.headers["cache-control"]).toBe("no-store");
  const base = { policy: "preview-masked-v1", kind: "frame", targetSha, nonce, jpegBase64: jpeg.toString("base64") };
  function proof(body: unknown, kind = "browser-preview") {
    const rawBody = Buffer.from(JSON.stringify(body));
    const domain = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${runId}\n${uid}\n`);
    const signature = sign(null, Buffer.concat([domain, createHash("sha256").update(rawBody).digest()]), proofKey.privateKey).toString("base64url");
    return { rawBody, signature };
  }
  const put = async (value: unknown, args: { kind?: string; url?: string; headers?: Record<string, string> } = {}) => {
    const signed = proof(value, args.kind);
    return app.inject({ method: "PUT", url: args.url ?? parent + "/browser-preview", payload: signed.rawBody,
      headers: { ...requestHeaders, "x-dev-agent-manager-signature": signed.signature, ...args.headers } });
  };
  return { app, store, task, lease, preview, source: preview.source, runId, parent, frameUrl, pageUrl, base, bind, put, proof, findBinding,
    changeOwner: async () => {
      binding = { ...binding, runOwner: "replacement-owner" };
      await store.updateTask(task.id, { runOwner: binding.runOwner });
    },
    leave: () => { active = false; }, revokeActor: () => { authenticated = false; },
  };
}

it("accepts signed preview API denials during a live review without disturbing its current frame", async () => {
  const f = await fixture(true);
  const { jpegBase64: _jpeg, ...common } = f.base;
  const report = { ...common, kind: "test-api-denials", sequence: 2, origins: ["https://blocked.example.invalid"] };
  expect((await f.put({ ...f.base, sequence: 1 })).statusCode).toBe(204);
  expect((await f.put({ ...report, projectId: 99 })).statusCode).toBe(400);
  for (const target of ["https://host.example.invalid/path?q=1", "https://user@example.invalid", "https://192.0.2.1"]) {
    expect((await f.put({ ...report, origins: [target] })).statusCode).toBe(400);
  }
  expect((await f.put(report, { kind: "activity" })).statusCode).toBe(403);
  expect((await f.put(report)).statusCode).toBe(204);
  expect((await f.put(report)).statusCode).toBe(409);
  expect((await f.put({ ...report, sequence: 3 })).statusCode).toBe(204);
  expect((await f.source.latestFrame(f.lease, new AbortController().signal))?.jpeg).toEqual(jpeg);
  expect((await f.put({ ...common, kind: "clear", sequence: 4 })).statusCode).toBe(204);
  expect(await f.preview.testApiDenials(f.lease)).toEqual({ taskId: f.task.id, runId: f.runId, actorUid: uid,
    projectId: 17, gitlabUserId: 7, origins: report.origins });
  await f.changeOwner();
  expect(await f.preview.testApiDenials(f.lease)).toBeUndefined();
  expect((await f.put({ ...report, sequence: 5 })).statusCode).toBe(409);
  const issue = await fixture();
  expect((await issue.put({ ...report, nonce: issue.base.nonce })).statusCode).toBe(404);
});

it("serves only a scoped signed latest frame to a same-origin project Reporter", async () => {
  const f = await fixture();
  expect((await f.app.inject({ url: f.frameUrl })).statusCode).toBe(401);
  expect((await f.app.inject({ url: f.frameUrl, headers: { ...reporter, "x-viewer": "5" } })).statusCode).toBe(404);
  expect((await f.app.inject({ url: f.pageUrl, headers: { ...reporter, "x-viewer": "5" } })).statusCode).toBe(404);
  expect((await f.app.inject({ url: f.frameUrl, headers: { ...reporter, origin: "https://another.example" } })).statusCode).toBe(403);
  expect((await f.app.inject({ url: f.pageUrl, headers: reporter })).statusCode).toBe(200);
  expect((await f.app.inject({ url: f.frameUrl, headers: reporter })).statusCode).toBe(204);
  expect((await f.put({ ...f.base, sequence: 1 }, { kind: "browser-artifacts" })).statusCode).toBe(403);
  expect((await f.put({ ...f.base, sequence: 1 }, { url: "/internal/substrate/runs/other/browser-preview" })).statusCode).toBe(404);
  expect((await f.put({ ...f.base, sequence: 1, policy: "raw-cdp" })).statusCode).toBe(400);
  expect((await f.put({ ...f.base, sequence: 1, targetSha: "b".repeat(40) })).statusCode).toBe(400);
  const tooWide = Buffer.from(jpeg);
  tooWide.writeUInt16BE(1281, 15);
  expect((await f.put({ ...f.base, sequence: 1, jpegBase64: tooWide.toString("base64") })).statusCode).toBe(400);
  expect((await f.put({ ...f.base, sequence: 1 })).statusCode).toBe(204);
  const image = await f.app.inject({ url: f.frameUrl, headers: reporter });
  expect(image.statusCode).toBe(200);
  expect(image.headers["cache-control"]).toBe("no-store");
  expect(image.headers["content-type"]).toBe("image/jpeg");
  expect(image.rawPayload).toEqual(jpeg);
  f.leave();
  expect((await f.app.inject({ url: f.frameUrl, headers: reporter })).statusCode).toBe(204);
  expect((await f.put({ ...f.base, sequence: 2 })).statusCode).toBe(404);
  f.revokeActor();
  expect((await f.put({ ...f.base, sequence: 2 })).statusCode).toBe(401);
});

it("rejects replays after expiry, explicit clear, replacement of the owner, and restart", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const f = await fixture();
  expect((await f.put({ ...f.base, sequence: 1 })).statusCode).toBe(204);
  vi.advanceTimersByTime(3_001);
  expect((await f.app.inject({ url: f.frameUrl, headers: reporter })).statusCode).toBe(204);
  expect((await f.put({ ...f.base, sequence: 1 })).statusCode).toBe(409);
  expect((await f.put({ ...f.base, sequence: 2 })).statusCode).toBe(204);
  const frame = await f.source.latestFrame(f.lease, new AbortController().signal);
  expect(frame).toBeDefined();
  expect((await f.put({ ...f.base, sequence: 3 })).statusCode).toBe(429);
  const { jpegBase64: _image, ...clear } = f.base;
  expect((await f.put({ ...clear, kind: "clear", sequence: 3 })).statusCode).toBe(204);
  expect(f.source.stillCurrent?.(frame!)).toBe(false);
  expect((await f.app.inject({ url: f.frameUrl, headers: reporter })).statusCode).toBe(204);
  expect((await f.put({ ...f.base, sequence: 2 })).statusCode).toBe(409);
  expect((await f.put({ ...f.base, sequence: 4 })).statusCode).toBe(429);
  await f.changeOwner();
  expect((await f.put({ ...f.base, sequence: 4 })).statusCode).toBe(409);
  const nonce = (await f.bind()).headers[nativePreviewNonceHeader];
  expect(nonce).not.toBe(f.base.nonce);
  const replacement = { ...f.base, sequence: 1, nonce };
  expect((await f.put(replacement)).statusCode).toBe(204);
  const restarted = createNativePlaywrightPreview(f.findBinding);
  expect(await restarted.receive(f.runId, actor, f.proof(replacement), async () => true)).toBe(409);
  await f.store.updateTask(f.task.id, { status: "CANCELLED" });
  expect((await f.app.inject({ url: f.frameUrl, headers: reporter })).statusCode).toBe(404);
});

it("keeps the internal request shape and body bounded", async () => {
  const f = await fixture();
  expect((await f.put({ ...f.base, sequence: 1 }, { headers: { "content-type": "text/plain" } })).statusCode).toBe(415);
  expect((await f.put({ ...f.base, sequence: 1, jpegBase64: "A".repeat(nativePreviewBodyLimit) })).statusCode).toBe(413);
  expect((await f.app.inject({ method: "GET", url: f.parent + "/browser-preview", headers: requestHeaders })).statusCode).toBe(404);
});
