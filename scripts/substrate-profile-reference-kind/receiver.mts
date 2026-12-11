import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import Fastify from "fastify";
import { registerSubstrateCodexGateway } from "../../apps/server/src/http/gateway-proxy.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { registerSubstrateReviewIntake, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { verifyManagerProof } from "../../apps/server/src/runtime/substrate/review-manager-proof.ts";
import type {
  SubstrateActorIdentity, SubstrateReviewDiscovery, SubstrateReviewResult,
} from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
let binding: (SubstrateReviewDiscovery & { actorName: string; atespace: string }) | undefined;
let managerKey: string | undefined;
let accepted: SubstrateReviewResult | undefined;
let modelCalls = 0;
const model = "gpt-5.4";
const bearer = "synthetic-profile-oauth";
const verify = substrateActorVerifier("https://idp.ate-system.svc");
const matches = (actor: SubstrateActorIdentity, runId?: string) => binding?.actorUid === actor.uid
  && binding.actorName === actor.name && binding.atespace === actor.atespace && (!runId || binding.runId === runId);

registerSubstrateReviewIntake(app, {
  async input(actor, runId) {
    if (!binding || !matches(actor, runId)) return undefined;
    const { actorName: _name, atespace: _space, ...input } = binding;
    return input;
  },
  async bindManagerKey(runId, actor, key) {
    if (!matches(actor, runId)) return "missing";
    if (managerKey && managerKey !== key) return "conflict";
    managerKey = key;
    return "accepted";
  },
  async recordResult(runId, actor, result, proof) {
    if (!binding || !matches(actor, runId) || binding.targetSha !== result.targetSha) return "missing";
    if (!managerKey || !verifyManagerProof(managerKey, runId, actor.uid, proof)) return "unverified";
    if (accepted) return "conflict";
    accepted = result;
    return "accepted";
  },
}, verify);
await registerSubstrateCodexGateway(app, {
  authorize: async token => {
    const actor = await verify(token);
    if (!actor || !managerKey || !matches(actor) || accepted) return;
    return { model, authorization: { bearer, accountId: "synthetic-account" }, isActive: async () => !accepted && matches(actor) };
  },
  modelUpstream: { fetch: (url, init) => {
    if (String(url) !== "https://chatgpt.com/backend-api/codex/responses") throw new Error("Unexpected Responses upstream");
    return fetch("https://receipt.sub-smoke.svc/backend-api/codex/responses", init);
  } },
});
app.post<{ Body: { model: string; store: boolean; input: unknown } }>("/backend-api/codex/responses", (request, reply) => {
  if (request.headers.authorization !== `Bearer ${bearer}` || request.headers["chatgpt-account-id"] !== "synthetic-account") {
    return reply.code(401).send();
  }
  if (!binding || modelCalls || request.body.model !== model || request.body.store !== false
    || !JSON.stringify(request.body.input).includes("/run/ci-agent-project-input/change-notice.json")) {
    return reply.code(400).send();
  }
  modelCalls++;
  return reply.type("text/event-stream").send(responseStream(JSON.stringify({ summary: "Stock Codex Profile draft",
    items: [{ changeId: "fixture:api", wire: "Verified immutable evidence" }] }), model, "profile-stock"));
});
app.addHook("onResponse", async (request, reply) => {
  const route = request.routeOptions.url;
  if (route?.startsWith("/internal/substrate/") || route === "/fixture/reference.git/*") {
    console.info("fixture-receipt", request.method, route, reply.statusCode);
  }
});
app.get("/health", () => ({ ready: true }));
app.put<{ Body: NonNullable<typeof binding> }>(fixture, async (request, reply) => {
  if (binding) return reply.code(409).send();
  binding = request.body;
  return reply.code(204).send();
});
app.get(fixture, () => ({ targetSha, actorUid: binding?.actorUid, keyBound: Boolean(managerKey), modelCalls, accepted }));

const gitRoot = mkdtempSync(join(tmpdir(), "profile-reference-git-"));
const repo = join(gitRoot, "fixture", "reference.git");
mkdirSync(join(gitRoot, "fixture"));
execFileSync("git", ["init", "--initial-branch=main", "--quiet", repo]);
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8" }).trim();
writeFileSync(join(repo, "evidence.txt"), "pinned revision\n");
symlinkSync("evidence.txt", join(repo, "evidence-link.txt"));
git("add", "evidence.txt", "evidence-link.txt");
git("commit", "--quiet", "-m", "Pinned");
const targetSha = git("rev-parse", "HEAD");
writeFileSync(join(repo, "evidence.txt"), "newer default revision\n");
git("commit", "--quiet", "-a", "-m", "New default");
app.addContentTypeParser("application/x-git-upload-pack-request", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
const verifyGitActor = substrateActorVerifier("https://idp.ate-system.svc");
app.route({
  method: ["GET", "POST"], url: "/fixture/reference.git/*",
  async handler(request, reply) {
    const url = new URL(request.url, "https://receiver.example.test");
    if (!((request.method === "GET" && url.pathname === "/fixture/reference.git/info/refs" && url.search === "?service=git-upload-pack")
      || (request.method === "POST" && url.pathname === "/fixture/reference.git/git-upload-pack" && !url.search))) {
      return reply.code(404).send();
    }
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    const actor = token && await verifyGitActor(token);
    if (!actor || !matches(actor)) return reply.code(401).send();
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const child = spawn("git", ["http-backend"], { env: {
      PATH: process.env.PATH, GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, CONTENT_LENGTH: String(body.length),
      CONTENT_TYPE: request.headers["content-type"] ?? "",
    }, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.end(body);
    const chunks: Buffer[] = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    const [code] = await once(child, "close");
    const data = Buffer.concat(chunks);
    const divider = data.indexOf("\r\n\r\n");
    if (code !== 0 || divider < 0) return reply.code(503).send();
    for (const line of data.subarray(0, divider).toString("utf8").split("\r\n")) {
      const split = line.indexOf(":");
      if (split < 0) continue;
      const name = line.slice(0, split);
      const value = line.slice(split + 1).trim();
      if (name.toLowerCase() === "status") reply.code(Number(value.split(" ")[0]));
      else reply.header(name, value);
    }
    return reply.send(data.subarray(divider + 4));
  },
});
await app.listen({ host: "0.0.0.0", port: 7070 });
