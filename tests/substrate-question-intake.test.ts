import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PRIVATE_QUESTION_AUDIENCE, registerPrivateQuestionIntake,
} from "../apps/server/src/modules/review-view/substrate-question-intake.ts";
import type {
  SubstrateQuestionBinding, SubstrateQuestionResult,
} from "../apps/server/src/modules/review-view/substrate-question-postgres.ts";

const issuer = "https://idp.example.test";
const route = "/internal/substrate/private-question";
const actor: SubstrateQuestionBinding["actor"] = { atespace: "private", name: "only", uid: randomUUID() };
const runId = randomUUID();
const signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "jwk" }).x!;
const prompt = "synthetic private evidence";
const inputSha256 = createHash("sha256").update(prompt).digest("hex");

function jwt(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const message = encode({ alg: "ES256", typ: "JWT" }) + "." + encode({
    iss: issuer, aud: [PRIVATE_QUESTION_AUDIENCE], iat: now, nbf: now - 5, exp: now + 300,
    sub: "actor/private/only", "actor.ate.dev": { atespace: actor.atespace, actorName: actor.name, actorUID: actor.uid },
    ...extra,
  });
  return message + "." + sign("sha256", Buffer.from(message), { key: signing.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  let logs = "";
  const app = Fastify({ logger: { stream: new Writable({ write(chunk, _, done) { logs += String(chunk); done(); } }) } });
  cleanup.push(async () => { await app.close(); });
  const token = jwt();
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const model = "fixed";
  const binding: SubstrateQuestionBinding = {
    actor, runId, questionId: "private-row", taskId: "hidden", runOwner: "worker", model, deadline, gitlabUserId: 11,
    method: "apikey", question: "private-sample", credentialId: "private-owner", projectPromptSnapshot: null,
    publicKey: null, inputSha256: null, consumed: false, staged: false,
    selection: { projectId: 1, generation: 1, viewId: "v", viewTaskId: "t", iid: 3, fileId: "f",
      anchor: { side: "new", hunkId: "h", line: 1 },
      position: { headSha: "a".repeat(40), baseSha: "b".repeat(40), startSha: "c".repeat(40),
        oldPath: "a", newPath: "a", newLine: 1 } },
  };
  let answer: SubstrateQuestionResult | undefined;
  const consume = vi.fn(async () => {
    if (binding.consumed) return false;
    binding.consumed = true;
    return true;
  });
  const read = vi.fn(async (identity: typeof actor, id?: string) =>
    identity.uid === actor.uid && (!id || id === runId) ? structuredClone(binding) : undefined);
  const recordModelFailure = vi.fn(async () => true);
  const prepare = vi.fn(async () => ({ prompt, inputSha256 }) as {prompt: string; inputSha256: string} | undefined);
  const upstream = vi.fn(async () => new Response("synthetic-wire"));
  const ticket = randomUUID();
  const issued = { sequence: 1, kind: "steer" as const, text: "private instruction", runId, actorUid: actor.uid, inputSha256 };
  const directions = {
    directionTicket: vi.fn(async () => ticket as string | undefined),
    takeDirection: vi.fn(async () => issued as typeof issued | undefined),
    confirmDirection: vi.fn(async () => true),
    consumeDirection: vi.fn(async () => [issued.text] as string[] | undefined),
  };
  const appliedSequences: (number | undefined)[] = [];
  registerPrivateQuestionIntake(app, {
    issuer, directions,
    store: {
      read, consume, recordModelFailure,
      async bind(_, key, digest) {
        binding.publicKey = key;
        binding.inputSha256 = digest;
        return true;
      },
      async stage(_, outcome, applied) {
        appliedSequences.push(applied);
        if (binding.staged) return JSON.stringify(answer) === JSON.stringify(outcome);
        answer = outcome;
        binding.staged = true;
        return true;
      },
    },
    access: {
      prompt: prepare,
      async directedResponses(_, current, consume) {
        if (!await current() || !await consume()) return;
        return { contentType: "application/json", stream: new Response("guided answer").body! };
      },
      async responses(_, body, current, once, _signal, refused, record) {
        if (JSON.stringify(body) !== JSON.stringify(modelRequest) || !await current() || !await once()) return;
        const remote = await upstream();
        if (!remote.ok) { refused?.("upstream_auth"); await record?.("model_http"); return; }
        return { contentType: binding.method === "oauth" ? "text/event-stream" : "application/json", stream: remote.body! };
      },
    },
  }, async () => signing.publicKey);
  const modelRequest = { model, store: false, input: prompt };
  const boot = (key = publicKey, actorToken = token, control?: string) => app.inject({
    method: "POST", url: route + "/input", headers: { ...headers, authorization: "Bearer " + actorToken,
      ...(control ? { "x-ci-agent-private-control": control } : {}) }, payload: { publicKey: key },
  });
  const submit = (kind: "responses" | "result" | "direction", payload: unknown,
    options: { domain?: string; id?: string; uid?: string; change?: boolean; token?: string } = {}) => {
    const raw = JSON.stringify(payload);
    const prefix = "ci-agent.substrate." + (options.domain ?? "private-question." + kind) + ".v1\n" +
      (options.id ?? runId) + "\n" + (options.uid ?? actor.uid) + "\n";
    const bytes = Buffer.concat([Buffer.from(prefix), createHash("sha256").update(raw).digest()]);
    return app.inject({
      method: kind === "result" ? "PUT" : "POST", url: route + "/" + runId + "/" + kind,
      payload: raw + (options.change ? " " : ""),
      headers: { ...headers, authorization: "Bearer " + (options.token ?? token),
        "x-ci-agent-signature": sign(null, bytes, keys.privateKey).toString("base64url") },
    });
  };
  return { ticket, issued, directions, appliedSequences, modelRequest, token, binding, consume, recordModelFailure, read, upstream, prepare, submit, boot, answer: () => answer, logs: () => logs };
}

describe("private question callback", () => {
  it("forwards only the exact private callback paths without proxy buffering or access logs", () => {
    const nginx = readFileSync(new URL("../apps/web/nginx.conf", import.meta.url), "utf8");
    const location = nginx.split('location ~ "^' + route + '/')[1]!.split("\n  }")[0]!;
    expect(location.startsWith('(input|[a-zA-Z0-9_-]{1,128}/(responses|result|direction))$" {')).toBe(true);
    for (const setting of ["proxy_request_buffering off;", "proxy_buffering off;", "access_log off;"]) {
      expect(location).toContain(setting);
    }
  });

  it("isolates JWT audiences and actor identities before disclosing input", async () => {
    const f = fixture();
    for (const token of [jwt({ aud: ["dev-agent-substrate-run-v1"] }), jwt({ exp: 1 }), jwt({ sub: "actor/private/other" }),
      jwt({ "actor.ate.dev": { atespace: "private", actorName: "only", actorUID: randomUUID() } })]) {
      expect((await f.boot(publicKey, token)).statusCode).toBe(404);
    }
    expect(f.prepare).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      const boot = await f.boot();
      expect(boot.headers["cache-control"]).toBe("no-store");
      expect(boot.json()).toEqual({ runId, actorUid: actor.uid, model: "fixed", method: "apikey", prompt,
        inputSha256, deadline: f.binding.deadline });
    }
    expect((await f.boot(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!)).statusCode).toBe(403);
  });

  it("signs each private direction operation and reauthorizes both delivery and confirmation", async () => {
    const f = fixture();
    const poll = { op: "poll", sequence: 1, inputSha256 };
    const take = { ...poll, op: "take", ticket: f.ticket };
    const confirm = { ...take, op: "confirm" };
    const api = fixture();
    expect((await api.boot(publicKey, api.token, "steer-v1")).json().control).toBeUndefined();
    f.binding.method = "oauth";
    f.binding.model = "gpt-6.2-sol";
    expect((await f.boot(publicKey, f.token, "unknown")).json().control).toBeUndefined();
    expect((await f.boot(publicKey, f.token, "steer-v1")).json().control).toBe("steer-v1");
    expect((await f.submit("direction", poll)).statusCode).toBe(409);
    await f.submit("responses", f.modelRequest);
    for (const options of [{ domain: "private-question.responses" }, { domain: "private-question.result" },
      { uid: randomUUID() }, { id: randomUUID() }, { change: true }, { token: jwt({ exp: 1 }) }]) {
      expect((await f.submit("direction", poll, options)).statusCode).toBe(404);
    }
    for (const patch of [{ inputSha256: "0".repeat(64) }, { sequence: 0 }, { sequence: 5 },
      { turnId: "spoofed" }, { text: "injected" }, { op: "take" }, { op: "confirm" }]) {
      expect((await f.submit("direction", { ...poll, ...patch })).statusCode).toBe(400);
    }
    expect(f.directions.directionTicket).not.toHaveBeenCalled();
    f.directions.directionTicket.mockResolvedValueOnce(undefined);
    expect((await f.submit("direction", poll)).statusCode).toBe(204);
    expect((await f.submit("direction", poll)).json()).toEqual({ ticket: f.ticket });
    f.prepare.mockResolvedValueOnce(undefined);
    expect((await f.submit("direction", take)).statusCode).toBe(403);
    expect(f.directions.takeDirection).not.toHaveBeenCalled();
    const response = await f.submit("direction", take);
    expect(response.json()).toEqual(f.issued);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(f.directions.takeDirection).toHaveBeenCalledWith(f.binding, 1, f.ticket);
    f.directions.takeDirection.mockResolvedValueOnce(undefined);
    expect((await f.submit("direction", take)).statusCode).toBe(409);
    f.prepare.mockResolvedValueOnce({ prompt, inputSha256: "0".repeat(64) });
    expect((await f.submit("direction", confirm)).statusCode).toBe(403);
    expect(f.directions.confirmDirection).not.toHaveBeenCalled();
    expect((await f.submit("direction", confirm)).statusCode).toBe(204);
    expect(f.directions.confirmDirection).toHaveBeenCalledWith(f.binding, 1, f.ticket);
    const model = { ...take, op: "model" };
    for (const patch of [{ input: "injected" }, { model: "other" }, { tools: [] }, { previous_response_id: "other" }]) {
      expect((await f.submit("direction", { ...model, ...patch })).statusCode).toBe(400);
    }
    expect(f.directions.consumeDirection).not.toHaveBeenCalled();
    expect((await f.submit("direction", model)).body).toBe("guided answer");
    expect(f.directions.consumeDirection).toHaveBeenCalledWith(f.binding, 1, f.ticket);
    f.directions.consumeDirection.mockResolvedValueOnce(undefined);
    expect((await f.submit("direction", model)).statusCode).toBe(403);
    expect((await f.submit("responses", f.modelRequest)).statusCode).toBe(409);
    expect((await f.submit("result", { status: "completed", inputSha256, answer: "ok", applied: 1 })).statusCode).toBe(204);
    expect(f.appliedSequences).toEqual([1]);
    expect((await f.submit("direction", poll)).statusCode).toBe(409);
    expect(f.logs()).not.toContain(f.ticket);
    expect(f.logs()).not.toContain(f.issued.text);
  });

  it("accepts a single model grant and only identical signed result retries", async () => {
    const f = fixture();
    const result = { status: "completed", inputSha256, answer: "private answer " + f.token };
    await f.boot();
    expect((await f.submit("result", result)).statusCode).toBe(409);
    for (const options of [{ domain: "review.responses" }, { domain: "private-question.result" }, { id: "another" },
      { uid: randomUUID() }, { change: true }, { token: jwt({ exp: 1 }) }]) {
      expect((await f.submit("responses", f.modelRequest, options)).statusCode).toBe(404);
    }
    expect(f.consume).not.toHaveBeenCalled();
    const response = await f.submit("responses", f.modelRequest);
    expect(response.body).toBe("synthetic-wire");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect((await f.submit("responses", f.modelRequest)).statusCode).toBe(409);
    expect((await f.boot()).statusCode).toBe(403);
    expect(f.upstream).toHaveBeenCalledOnce();
    for (const patch of [{ answer: " " }, { answer: "x".repeat(24001) }, { inputSha256: "0".repeat(64) }, { log: "no" }]) {
      expect((await f.submit("result", { ...result, ...patch })).statusCode).toBe(400);
    }
    expect((await f.submit("result", result, { change: true })).statusCode).toBe(404);
    expect((await f.submit("result", result, { domain: "review.result" })).statusCode).toBe(404);
    expect((await f.submit("result", result)).statusCode).toBe(204);
    expect((await f.submit("result", result)).statusCode).toBe(204);
    expect((await f.submit("result", { ...result, answer: "overwrite" })).statusCode).toBe(409);
    expect(f.answer()).toEqual({ status: "completed", answer: "private answer [REDACTED]" });
    expect(f.logs()).not.toContain(f.token);
    expect(f.logs()).not.toMatch(/private answer|synthetic private evidence/);
  });

  it("relays the private OAuth event stream without a second grant or opaque headers", async () => {
    const f = fixture();
    f.binding.method = "oauth";
    const frames = 'data: {"type":"response.completed"}\n\n';
    f.upstream.mockResolvedValueOnce(new Response(frames, { headers: { "X-Private": "private detail" } }));
    expect((await f.boot()).json().method).toBe("oauth");
    const response = await f.submit("responses", f.modelRequest);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.headers["x-private"]).toBeUndefined();
    expect(response.body).toBe(frames);
    expect((await f.submit("responses", f.modelRequest)).statusCode).toBe(409);
    expect(f.logs()).not.toContain("response.completed");
  });

  it("keeps the request silent and only gives the operator a fixed failure category", async () => {
    const f = fixture();
    f.binding.method = "oauth";
    f.upstream.mockResolvedValueOnce(new Response("private detail", { status: 403 }));
    f.recordModelFailure.mockRejectedValueOnce(new Error("private storage detail"));
    await f.boot();
    const result = await f.submit("responses", f.modelRequest);
    expect(result.statusCode).toBe(403);
    expect(result.body).toBe("");
    expect(f.recordModelFailure).toHaveBeenCalledWith(expect.objectContaining({ runId, taskId: "hidden" }), "model_http");
    expect((await f.submit("responses", f.modelRequest)).statusCode).toBe(409);
    const events = f.logs().trim().split("\n").map(line => JSON.parse(line));
    expect(events).toEqual([expect.objectContaining({ reason: "upstream_auth", msg: "Private evidence response unavailable" })]);
    expect(f.logs()).not.toMatch(/private detail|storage detail|synthetic private evidence|private-row|private-owner|private-sample|reqId|url|authorization|signature/i);
    for (const value of [f.token, runId, actor.uid, inputSha256]) expect(f.logs()).not.toContain(value);
  });

  it("denies a stale owner before consuming, and a revoked owner before staging", async () => {
    const f = fixture();
    await f.boot();
    f.read.mockResolvedValueOnce(structuredClone(f.binding));
    f.binding.runOwner = "other";
    expect((await f.submit("responses", f.modelRequest)).statusCode).toBe(403);
    expect(f.upstream).not.toHaveBeenCalled();
    expect(f.recordModelFailure).not.toHaveBeenCalled();
    const result = { status: "failed", inputSha256 };
    f.prepare.mockResolvedValueOnce(undefined);
    expect((await f.submit("result", result)).statusCode).toBe(403);
    expect(f.answer()).toBeUndefined();
    expect((await f.submit("result", result)).statusCode).toBe(204);
    expect(f.answer()).toEqual({ status: "failed" });
  });

  it("bounds the body and withholds internal exceptions", async () => {
    const f = fixture();
    await f.boot();
    expect((await f.submit("result", { inputSha256, answer: "x".repeat(170000) })).statusCode).toBe(413);
    f.upstream.mockRejectedValueOnce(new Error("private detail"));
    const response = await f.submit("responses", f.modelRequest);
    expect(response.statusCode).toBe(503);
    expect(response.body + f.logs()).not.toContain("private detail");
    expect((await f.submit("responses", f.modelRequest)).statusCode).toBe(409);
  });
});
