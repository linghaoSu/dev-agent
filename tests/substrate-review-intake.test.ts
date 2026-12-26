import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  registerSubstrateReviewIntake, SUBSTRATE_REVIEW_AUDIENCE, substrateActorVerifier,
} from "../apps/server/src/runtime/substrate/review-intake.ts";

import { registerSubstrateReviewIndexIntake } from "../apps/server/src/runtime/substrate/review-index-intake.ts";
import { REVIEW_INDEX_AUDIENCE, REVIEW_INDEX_MAX_RESULT_BYTES } from "../packages/shared/src/substrate-review-index.ts";
import { registerSubstrateDependencyScanIntake } from "../apps/server/src/runtime/substrate/dependency-scan-intake.ts";
import { DEPENDENCY_SCAN_AUDIENCE, GO_SCAN_RESULT_MAX_BYTES } from "../packages/shared/src/dependency-go-refs.ts";

const issuer = "https://idp.example.test";
const identity = { atespace: "ci", name: "review-actor", uid: "049cf8ad-a19a-4a92-90d1-799affa6d161" };
const runPath = "/internal/substrate/runs/review-run";
const targetSha = "a".repeat(40);
let signing: CryptoKeyPair;

beforeAll(async () => {
  signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
});

async function token(overrides: Record<string, unknown> = {}) {
  const encode = (part: unknown) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const data = `${encode({ alg: "ES256", typ: "JWT", kid: "test-signing-key" })}.${encode({
    iss: issuer, aud: [SUBSTRATE_REVIEW_AUDIENCE], iat: now, nbf: now - 300, exp: now + 300,
    sub: "actor/ci/review-actor", "actor.ate.dev": { atespace: identity.atespace, actorName: identity.name, actorUID: identity.uid },
    ...overrides,
  })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing.privateKey, Buffer.from(data));
  return `${data}.${Buffer.from(signature).toString("base64url")}`;
}

describe("authenticated Substrate review intake", () => {
  it("reports an export failure after a clean implementation exit without forwarding raw Runner errors", async () => {
    // @ts-expect-error The manager image uses plain ESM.
    const { runnerFailureStage } = await import("../docker/substrate-review/actor-io.mjs");
    const { substrateFailureMessage } = await import("../apps/server/src/runtime/substrate/review-receipt.ts");
    const receipt = { state: "failed", implementation: true, exitCode: 0, error: "candidate_unavailable" };
    const stage = runnerFailureStage(receipt, receipt);
    expect(substrateFailureMessage({ targetSha, status: "failed", stage })).toBe("Substrate 在生成或校验候选提交时失败");
    expect(runnerFailureStage(receipt, { ...receipt, error: "other" })).toBe("process");
    expect(runnerFailureStage({ ...receipt, exitCode: 1 }, receipt)).toBe("process");
  });

  it("only reports exit codes that were present in the signed failure", async () => {
    const { substrateFailureMessage } = await import("../apps/server/src/runtime/substrate/review-receipt.ts");
    const failure = { targetSha, status: "failed" } as const;
    expect(substrateFailureMessage(failure)).toBe("Substrate 任务失败，未记录失败阶段");
    expect(substrateFailureMessage({ ...failure, stage: "review-json" })).toBe("Substrate 在解析评审 JSON 数据时失败");
    expect(substrateFailureMessage({ ...failure, stage: "process", exitCode: 17 })).toContain("Runner 退出码 17");
  });

  it("accepts the Substrate Actor claim and declines wrong scope or expired JWTs", async () => {
    const verify = substrateActorVerifier(issuer, async () => signing.publicKey);
    expect(await verify(await token())).toEqual(identity);
    for (const claims of [
      { iss: "https://foreign.example.test" }, { aud: ["unrelated"] }, { exp: 1 },
      { sub: "worker-for-actor/ci/review-actor", "worker-for-actor.ate.dev": {} },
      { sub: "actor/ci/other" },
    ]) expect(await verify(await token(claims))).toBeUndefined();
    const signed = await token();
    const [header, payload] = signed.split(".");
    expect(await verify(`${header}.${payload}.AAAAAAAAAAAA`)).toBeUndefined();
  });

  it("waits for a signed future iat and fully verifies the same token once, including expiry", async () => {
    const iat = Math.floor(Date.now() / 1000) + 2;
    const accepted = await token({ iat });
    const expired = await token({ iat, exp: iat });
    const keys = vi.fn(async () => signing.publicKey);
    const verify = substrateActorVerifier(issuer, keys);
    const [a, b] = await Promise.all([verify(accepted), verify(expired)]);
    expect(Date.now()).toBeGreaterThanOrEqual(iat * 1000);
    expect(a).toEqual(identity);
    expect(b).toBeUndefined();
    expect(keys).toHaveBeenCalledTimes(4);
  });

  it("rechecks once if the clock reaches iat between rejection and scheduling", async () => {
    const now = Math.floor(Date.now() / 1000);
    const signed = await token({ iat: now + 1 });
    const keys = vi.fn(async () => signing.publicKey);
    const verify = substrateActorVerifier(issuer, keys);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000 + 999);
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(now * 1000 + 999).mockImplementationOnce(() => {
      vi.setSystemTime((now + 1) * 1000);
      return (now + 1) * 1000;
    });
    try {
      expect(await verify(signed)).toEqual(identity);
      expect(keys).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("never waits on invalid signatures, other claims, or an iat beyond the callback budget", async () => {
    const now = Math.floor(Date.now() / 1000);
    const future = now + 4;
    const unsigned = (await token({ iat: future })).split(".").slice(0, 2).join(".") + ".AAAAAAAA";
    const verify = substrateActorVerifier(issuer, async () => signing.publicKey);
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    const register = vi.spyOn(response, "once");
    for (const signed of [
      unsigned, await token({ iat: now + 10 }), await token({ iat: future, iss: "https://foreign.example.test" }),
      await token({ iat: future, aud: ["unrelated"] }), await token({ iat: future, exp: now }),
      await token({ iat: future, nbf: future }), await token({ iat: now - 3601 }),
    ]) expect(await verify(signed, response)).toBeUndefined();
    expect(register).not.toHaveBeenCalled();
  });

  it("cancels the signed clock wait when the response closes", async () => {
    const keys = vi.fn(async () => signing.publicKey);
    const verify = substrateActorVerifier(issuer, keys);
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    const original = response.listenerCount("close");
    const pending = verify(await token({ iat: Math.floor(Date.now() / 1000) + 4 }), response);
    await vi.waitFor(() => expect(response.listenerCount("close")).toBe(original + 1));
    response.emit("close");
    expect(await pending).toBeUndefined();
    expect(response.listenerCount("close")).toBe(original);
    expect(keys).toHaveBeenCalledTimes(1);
  });

  it("preserves the signed stateless epoch and refuses ambiguous run audiences", async () => {
    const verify = substrateActorVerifier(issuer, async () => signing.publicKey);
    const aud = [SUBSTRATE_REVIEW_AUDIENCE, SUBSTRATE_REVIEW_AUDIENCE + "/second"];
    expect(await verify(await token({ aud }))).toEqual({ ...identity, epoch: "second" });
    expect(await verify(await token({ aud: [...aud, SUBSTRATE_REVIEW_AUDIENCE + "/first"] }))).toBeUndefined();
  });

  it("dispatches only authenticated bounded input/result requests and redacts the presented token", async () => {
    const app = Fastify();
    const staged = { runId: "review-run", actorUid: identity.uid, baseSha: "b".repeat(40), targetBranch: "main", targetSha,
      prompt: "Review this change", repositoryUrl: "https://git.example.test/group/project.git" };
    const input = vi.fn(async () => staged);
    const bindManagerKey = vi.fn(async (): Promise<"accepted"> => "accepted");
    const recordResult = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateReviewIntake(app, { input, bindManagerKey, recordResult }, substrateActorVerifier(issuer, async () => signing.publicKey));
    try {
      expect((await app.inject({ method: "GET", url: "/internal/substrate/run/input" })).statusCode).toBe(401);
      expect(input).not.toHaveBeenCalled();
      const jwt = await token();
      const headers = { authorization: `Bearer ${jwt}` };
      const response = await app.inject({ method: "GET", url: "/internal/substrate/run/input", headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual({ ...staged, supportsFailureStage: true });
      expect(input).toHaveBeenCalledWith(identity, undefined);
      expect((await app.inject({ method: "GET", url: `${runPath}/input`, headers })).statusCode).toBe(200);
      expect(input).toHaveBeenLastCalledWith(identity, "review-run");
      const publicKey = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
      expect((await app.inject({ method: "PUT", url: `${runPath}/manager-key`, headers, payload: { publicKey } })).statusCode).toBe(204);
      expect(bindManagerKey).toHaveBeenCalledWith("review-run", identity, publicKey);
      const payload = { targetSha, status: "completed", review: {
        comments: [{ body: `Observed ${jwt}` }],
        resolvedDiscussions: [
          { discussionId: "fixed-thread", evidence: `Verified ${jwt}` },
          { discussionId: `sk-${"a".repeat(24)}`, evidence: "Discard a sensitive identifier" },
        ],
      } };
      expect((await app.inject({ method: "PUT", url: `${runPath}/result`, headers, payload })).statusCode).toBe(403);
      expect(recordResult).not.toHaveBeenCalled();
      const raw = `${JSON.stringify(payload)}\n`;
      const signedHeaders = { ...headers, "content-type": "application/json", "x-dev-agent-manager-signature": "fixture-signature" };
      const result = await app.inject({ method: "PUT", url: `${runPath}/result`, headers: signedHeaders, payload: raw });
      expect(result.statusCode).toBe(204);
      expect(recordResult).toHaveBeenCalledWith("review-run", identity,
        { targetSha, status: "completed", review: { comments: [{ body: "Observed [REDACTED]" }],
          resolvedDiscussions: [{ discussionId: "fixed-thread", evidence: "Verified [REDACTED]" }],
        } },
        { rawBody: Buffer.from(raw), signature: "fixture-signature" });
      expect((await app.inject({ method: "PUT", url: `${runPath}/result`, headers: signedHeaders,
        payload: { targetSha, status: "failed", output: jwt } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PUT", url: `${runPath}/result`, headers: signedHeaders,
        payload: { targetSha, status: "failed", stage: jwt } })).statusCode).toBe(400);
      expect(recordResult).toHaveBeenCalledTimes(1);
      const failure = { targetSha, status: "failed", stage: "review-json" };
      expect((await app.inject({ method: "PUT", url: `${runPath}/result`, headers, payload: failure })).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: `${runPath}/result`, headers: signedHeaders, payload: failure })).statusCode).toBe(204);
      expect(recordResult).toHaveBeenLastCalledWith("review-run", identity, failure, expect.anything());
    } finally { await app.close(); }
  });

  it("negotiates fixed model failure stages for view rounds and rejects provider details", async () => {
    const app = Fastify();
    const staged = { runId: "review-run", actorUid: identity.uid, targetBranch: "main", targetSha, baseSha: "b".repeat(40),
      outputKind: "view-round" as const, viewRound: { viewId: "view", attempt: "initial", files: {} },
      prompt: "Synthetic review view", repositoryUrl: "https://git.example.test/group/project.git" };
    const recordResult = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateReviewIntake(app, { input: async () => staged, bindManagerKey: async () => "missing", recordResult },
      substrateActorVerifier(issuer, async () => signing.publicKey));
    try {
      const headers = { authorization: `Bearer ${await token()}`, "x-dev-agent-manager-signature": "fixture-signature" };
      expect((await app.inject({ method: "GET", url: `${runPath}/input`, headers })).json()).toMatchObject({ supportsReviewModelFailure: true });
      const put = (payload: object) => app.inject({ method: "PUT", url: `${runPath}/result`, headers, payload });
      const failure = { targetSha, status: "failed", stage: "model-access", exitCode: 1 };
      expect((await put(failure)).statusCode).toBe(204);
      expect((await put({ ...failure, stage: "model-unavailable" })).statusCode).toBe(204);
      expect((await put({ ...failure, message: "private-account" })).statusCode).toBe(400);
      expect(recordResult).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it("advertises and accepts only fixed final-answer failure details for implementation receipts", async () => {
    const app = Fastify();
    const staged = { runId: "review-run", actorUid: identity.uid, baseSha: targetSha, targetBranch: "main", targetSha,
      issueIid: 7, outputKind: "approved-issue-implementation" as const, prompt: "Synthetic implementation",
      repositoryUrl: "https://git.example.test/group/project.git" };
    const recordResult = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateReviewIntake(app, { input: async () => staged, bindManagerKey: async () => "missing", recordResult },
      substrateActorVerifier(issuer, async () => signing.publicKey));
    try {
      const headers = { authorization: `Bearer ${await token()}`,
        "content-type": "application/json", "x-dev-agent-manager-signature": "fixture-signature" };
      const response = await app.inject({ method: "GET", url: `${runPath}/input`, headers });
      expect(response.json()).toEqual({
        ...staged, supportsFailureStage: true, supportsFinalAnswerFailure: true, finalAnswerDeclineReasonVersion: 1,
      });
      const put = (payload: object) => app.inject({ method: "PUT", url: `${runPath}/result`, headers, payload });
      const failure = { targetSha, status: "failed", stage: "final-answer" } as const;
      expect((await put(failure)).statusCode).toBe(204);
      const scoped = { ...failure, finalAnswerFailure: "declined" } as const;
      expect((await put(scoped)).statusCode).toBe(204);
      expect(recordResult).toHaveBeenLastCalledWith("review-run", identity, scoped, expect.anything());
      const diagnosed = { ...scoped, declineReason: "verification-unavailable" };
      expect((await put(diagnosed)).statusCode).toBe(204);
      expect(recordResult).toHaveBeenLastCalledWith("review-run", identity, diagnosed, expect.anything());
      for (const invalid of [
        { ...scoped, finalAnswerFailure: "synthetic answer body" },
        { ...diagnosed, declineReason: "synthetic answer body" },
        { ...diagnosed, finalAnswerFailure: undefined },
        { ...diagnosed, finalAnswerFailure: "missing" },
        { ...diagnosed, stage: "model" },
        { ...diagnosed, exitCode: 2 },
        { ...diagnosed, status: "completed", review: { comments: [] } },
      ]) expect((await put(invalid)).statusCode).toBe(400);
      expect(recordResult).toHaveBeenCalledTimes(3);
    } finally { await app.close(); }
  });

  it("keeps candidate bytes and the Manager signature bound to the authenticated run", async () => {
    const app = Fastify();
    const recordGitCandidate = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateReviewIntake(app, { input: async () => undefined, bindManagerKey: async () => "missing",
      recordResult: async () => "missing", recordGitCandidate }, substrateActorVerifier(issuer, async () => signing.publicKey));
    try {
      const url = `${runPath}/git-candidate`;
      const value = { targetSha, baseSha: "b".repeat(40), candidateSha: "c".repeat(40), candidateTree: "d".repeat(40),
        bundleSha256: "e".repeat(64), bundle: "Zml4dHVyZQ" };
      const payload = `${JSON.stringify(value)}\n`;
      const headers = { "content-type": "application/json", authorization: `Bearer ${await token()}` };
      expect((await app.inject({ method: "PUT", url, headers: { ...headers, authorization: `Bearer ${await token({ aud: ["other"] })}` }, payload })).statusCode).toBe(401);
      expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(403);
      const signed = { ...headers, "x-dev-agent-manager-signature": "candidate-signature" };
      expect((await app.inject({ method: "PUT", url, headers: signed, payload: JSON.stringify({ ...value, candidateSha: "truncated" }) })).statusCode).toBe(400);
      expect(recordGitCandidate).not.toHaveBeenCalled();
      expect((await app.inject({ method: "PUT", url, headers: signed, payload })).statusCode).toBe(204);
      expect(recordGitCandidate).toHaveBeenCalledOnce();
      expect(recordGitCandidate).toHaveBeenCalledWith("review-run", identity, value,
        { rawBody: Buffer.from(payload), signature: "candidate-signature" });
    } finally { await app.close(); }
  });
});


describe("authenticated Substrate dependency scan intake", () => {
  it("requires the scan audience and accepts only bounded typed results", async () => {
    const app = Fastify();
    const runId = "scan-run";
    const staged = { runId, targetSha, repositoryUrl: "https://git.example.test/project.git", modules: ["example.test/api"] };
    const input = vi.fn(async () => staged);
    const recordResult = vi.fn(async (): Promise<"accepted"> => "accepted");
    const recordIndex = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateDependencyScanIntake(app, { input, recordResult, recordIndex }, issuer,
      substrateActorVerifier(issuer, async () => signing.publicKey, DEPENDENCY_SCAN_AUDIENCE));
    try {
      const discovery = "/internal/substrate/scans/input";
      const resultPath = `/internal/substrate/scans/${runId}/result`;
      const reviewToken = { authorization: `Bearer ${await token()}` };
      expect((await app.inject({ method: "GET", url: discovery, headers: reviewToken })).statusCode).toBe(401);
      expect(input).not.toHaveBeenCalled();
      const headers = { authorization: `Bearer ${await token({ aud: [DEPENDENCY_SCAN_AUDIENCE] })}` };
      expect((await app.inject({ method: "GET", url: discovery, headers })).json()).toEqual(staged);
      expect(input).toHaveBeenCalledWith(identity);
      expect((await app.inject({ method: "PUT", url: resultPath, headers,
        payload: { targetSha, status: "completed", files: { "client.go": [{}] } } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PUT", url: resultPath, headers: { ...headers, "content-type": "application/json" },
        payload: " ".repeat(GO_SCAN_RESULT_MAX_BYTES + 1) })).statusCode).toBe(413);
      expect(recordResult).not.toHaveBeenCalled();
      const outcome = { targetSha, status: "completed", files: { "client.go": [
        { spec: "example.test/api/v1", name: "List", line: 3 },
      ] } };
      expect((await app.inject({ method: "PUT", url: resultPath, headers, payload: outcome })).statusCode).toBe(204);
      expect(recordResult).toHaveBeenCalledWith(identity, runId, outcome);
      const index = gzipSync('{"version":9,"files":{}}');
      const upload = `/internal/substrate/scans/${runId}/index`;
      const indexHeaders = { ...headers, "content-type": "application/gzip", "x-dev-agent-target-sha": targetSha };
      expect((await app.inject({ method: "PUT", url: upload, headers: { ...indexHeaders, ...reviewToken }, payload: index })).statusCode).toBe(401);
      expect((await app.inject({ method: "PUT", url: upload, headers: indexHeaders, payload: Buffer.from("invalid") })).statusCode).toBe(400);
      expect(recordIndex).not.toHaveBeenCalled();
      expect((await app.inject({ method: "PUT", url: upload, headers: indexHeaders, payload: index })).statusCode).toBe(204);
      expect(recordIndex).toHaveBeenCalledWith(identity, runId, targetSha, index);
    } finally { await app.close(); }
  });
});

describe("authenticated Substrate review index intake", () => {
  it("requires the independent Actor audience and bounds exact run callbacks", async () => {
    const app = Fastify();
    const runId = "review-index-" + "c".repeat(40);
    const discovery = "/internal/substrate/review-index/input";
    const resultPath = `/internal/substrate/review-index/${runId}/result`;
    const staged = { runId, headSha: targetSha, previousHeadSha: "b".repeat(40),
      commits: [targetSha], repositoryUrl: "https://git.example.test/project.git" };
    const input = vi.fn(async () => staged);
    const recordResult = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateReviewIndexIntake(app, { input, recordResult }, issuer,
      substrateActorVerifier(issuer, async () => signing.publicKey, REVIEW_INDEX_AUDIENCE));
    try {
      const headers = { authorization: `Bearer ${await token({ aud: [REVIEW_INDEX_AUDIENCE] })}` };
      expect((await app.inject({ method: "GET", url: discovery })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: discovery,
        headers: { authorization: `Bearer ${await token()}` } })).statusCode).toBe(401);
      expect(input).not.toHaveBeenCalled();
      const discovered = await app.inject({ method: "GET", url: discovery, headers });
      expect(discovered.json()).toEqual(staged);
      expect(discovered.headers["cache-control"]).toBe("no-store");
      expect(input).toHaveBeenCalledWith(identity);
      expect((await app.inject({ method: "PUT", url: "/internal/substrate/review-index/another-run/result",
        headers, payload: {} })).statusCode).toBe(404);
      expect((await app.inject({ method: "PUT", url: resultPath, headers,
        payload: { index: "x".repeat(REVIEW_INDEX_MAX_RESULT_BYTES) } })).statusCode).toBe(413);
      expect(recordResult).not.toHaveBeenCalled();
      const payload = { headSha: targetSha, status: "failed" };
      expect((await app.inject({ method: "PUT", url: resultPath, headers, payload })).statusCode).toBe(204);
      expect(recordResult).toHaveBeenCalledWith(identity, runId, payload);
    } finally { await app.close(); }
  });
});
