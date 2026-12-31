import Fastify from "fastify";
import { registerPrivateQuestionIntake, PRIVATE_QUESTION_AUDIENCE } from "../apps/server/src/modules/review-view/substrate-question-intake.ts";
import { createLiveAnswerBridge } from "../apps/server/src/runtime/substrate/live-answer-bridge.ts";
import { substrateActorName } from "../apps/server/src/runtime/substrate/actor-service.ts";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { responseStream } from "./helpers/codex-responses-fixture.mjs";
import type { Task } from "../packages/shared/src/types.ts";
import { parseReviewQuestionImages } from "../apps/server/src/review-question-images.ts";
import { createSubstrateQuestionAccess } from "../apps/server/src/modules/review-view/substrate-question-access.ts";
import { createDockerQuestionResponsesGrants } from "../apps/server/src/modules/review-view/docker-question-responses.ts";
import { encodeHistory } from "../apps/server/src/modules/review-view/question-history.ts";
import { estimateProfileTokens } from "../packages/shared/src/project-profile.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(method: "apikey" | "oauth", turns?: ReturnType<typeof createLiveAnswerBridge>) {
  const root = await mkdtemp(path.join(tmpdir(), "private-question-"));
  dirs.push(root);
  await mkdir(path.join(root, "fixture"));
  await writeFile(path.join(root, "fixture", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-key" }), { mode: 0o600 });
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const task = {
    id: "task", trigger: "SESSION_ASK", privateReviewQuestion: true, agent: "codex", generation: 8, headSha,
    project: { id: 1001, pathWithNamespace: "group/project" }, mergeRequest: { iid: 46 },
    runOwner: "worker", status: "RUNNING", payload: {},
  } as Task;
  const version = { id: 9, merge_request_id: 306, state: "collected", head_commit_sha: headSha,
    base_commit_sha: baseSha, start_commit_sha: startSha, diffs: [
      { old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old-side\n+selected-side" },
      { old_path: "other.ts", new_path: "other.ts", diff: "@@ -1 +1 @@\n-old\n+unrelated" },
    ] };
  const user = { id: 42, scopes: ["read_api"], accessToken: "not-sent", username: "viewer",
    accessTokenExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const credential = { id: "fixture", method, agent: "codex" as const, ownerGitlabUserId: user.id,
    ownerUsername: "viewer", label: "fixture", createdAt: "", updatedAt: "" };
  const binding = {
    taskId: task.id, runOwner: "worker", gitlabUserId: user.id, credentialId: credential.id, method,
    model: method === "oauth" ? "gpt-6.2-sol" : "project-model", question: "Why?",
    projectPromptSnapshot: "Project glossary", promptLanguageSnapshot: "en" as const,
    deadline: user.accessTokenExpiresAt, inputSha256: null as string | null,
    selection: { projectId: 1001, iid: 46, generation: 8, viewId: "view", viewTaskId: "view-task", fileId: "run",
      anchor: { hunkId: "first", side: "new" as const, line: 1 },
      position: { headSha, baseSha, startSha, oldPath: "src/run.ts", newPath: "src/run.ts", newLine: 1 } },
  };
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response("synthetic output", { headers: { "content-type": method === "oauth" ? "text/event-stream; charset=UTF-8" : "application/json" } }));
  const membership = vi.fn(async () => 40);
  const getAuthorization = vi.fn(async () => ({ bearer: "synthetic-access", accountId: "synthetic-account" }));
  const evidenceAccess = {
    userAuth: { authenticateUserId: async () => user },
    gitlabForUser: () => ({
      getProject: async () => ({ id: 1001, path_with_namespace: "group/project" }),
      getMergeRequest: async () => ({ id: 306, iid: 46, project_id: 1001, state: "opened", sha: headSha,
        diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: headSha } }),
      listMergeRequestDiffVersions: async () => [version], getMergeRequestDiffVersion: async () => version,
      downloadMergeRequestRawDiff: async () => new Response("diff --git a/other.ts b/other.ts\n@@ -1 +1 @@\n-old\n+raw line\n" +
        'diff --git "a/docs/\\346\\226\\207.md" "b/docs/\\346\\226\\207.md"\n@@ -1 +1 @@\n-old\n+quoted path\n').body,
    }),
    projectAccess: membership,
  };
  const resolver = createSubstrateQuestionAccess({
    ...evidenceAccess, config: { credentialsRoot: root }, getAuthorization, modelUpstream: { fetch },
    store: { getTask: async () => task, getCredential: async () => credential,
      listCredentialBindingsForTargets: async () => [{ id: "binding", credentialId: credential.id, credential,
        targetKind: "project", targetRef: "1001", boundByUserId: 42, boundAt: "", runnerAgent: "codex" }] },
    credentialGitLab: { getUser: async () => ({ state: "active" }), getProjectMemberAll: async () => ({ access_level: 40 }),
      getGroupMemberAll: async () => undefined },
  }, turns);
  const controller = new AbortController();
  const current = vi.fn(async () => true);
  const consume = vi.fn(async () => true);
  const input = await resolver.prompt(binding, current, controller.signal);
  if (!input) throw new Error("Expected private evidence");
  binding.inputSha256 = input.inputSha256;
  const payload = { model: binding.model, input: input.prompt, store: false };
  const refusal = vi.fn();
  const record = vi.fn(async () => true);
  const send = (body: unknown = payload) => resolver.responses(binding, body, current, consume, controller.signal, refusal, record);
  return { resolver, fetch, send, refusal, record, current, consume, controller, payload, input, user, task, getAuthorization, binding, membership, credential, version, evidenceAccess };
}

it("binds Docker and Substrate to the same compact private follow-up without losing the selected line or open issue", async () => {
  const f = await fixture("apikey");
  const latest = { question: "Which branch?", answer: "The new branch uses a deadline." };
  const background = { question: "Earlier explanation?", answer: "background ".repeat(1350) };
  const open = { question: "Can a timed out write be retried? " + "界".repeat(600), answer: null };
  const rows = [latest, background, open].map((turn, i) => ({
    ...turn, id: String(i), parent: i === 2 ? null : String(i + 1),
  }));
  const history = encodeHistory("follow", "0", rows)!;
  // The previous contiguous prefix filled the budget before reaching the open question.
  const prefix = JSON.stringify([background, latest]);
  expect(Buffer.byteLength(prefix)).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(JSON.stringify([open, background, latest]))).toBeGreaterThan(16 * 1024);
  const binding = { ...f.binding, inputSha256: null, history, questionId: "follow",
    selection: { ...f.binding.selection, replyToQuestionId: "0" } };
  const prompt = (history: string) => f.resolver.prompt({ ...binding, history }, f.current, f.controller.signal);
  const before = (await prompt(prefix))!;
  const after = (await prompt(history))!;
  expect(after.prompt).toContain("selected-side");
  expect(after.prompt).toContain(latest.answer);
  expect(after.prompt).toContain(open.question);
  expect(after.prompt).toContain('"omittedTurnsBefore":1');
  expect(after.prompt).toContain("other.ts");
  expect(after.prompt).not.toMatch(/background|not-sent|synthetic-key/);
  const measure = (text: string) => ({ utf8Bytes: Buffer.byteLength(text), estimatedTokens: estimateProfileTokens(text) });
  const sizes = { before: measure(before.prompt), after: measure(after.prompt) };
  expect(sizes.after.utf8Bytes).toBeLessThan(sizes.before.utf8Bytes);
  expect(sizes.after.estimatedTokens).toBeLessThan(sizes.before.estimatedTokens);

  const docker = createDockerQuestionResponsesGrants({
    ...f.evidenceAccess, getTask: async () => ({ ...f.task, payload: { runnerRoute: "docker" } }),
    grants: { load: async () => binding, issue: vi.fn(), revoke: vi.fn() },
  });
  const verify = (inputSha256: string) => docker.verifyClaim(binding, {
    backend: "docker", taskId: f.task.id, attemptId: "local", imageId: "sha256:" + "a".repeat(64),
    containerId: "b".repeat(64), inputSha256,
  });
  expect(await verify(after.inputSha256)).toBe(true);
  expect(await verify(before.inputSha256)).toBe(false);
  binding.history = encodeHistory("follow", "0", [{ ...rows[0]!, answer: "答".repeat(6000) }, ...rows.slice(1)])!;
  const clipped = (await prompt(binding.history))!;
  expect(clipped.prompt).toContain('"answerTailOmitted":true');
  expect(await verify(clipped.inputSha256)).toBe(true);
  expect(await verify(after.inputSha256)).toBe(false);
  binding.history = history;
  // Neither adapter may reuse the prompt after the pinned file changes.
  f.version.diffs[1]!.diff += "-changed";
  expect(await verify(after.inputSha256)).toBe(false);
  expect(await f.resolver.prompt({ ...binding, inputSha256: after.inputSha256 }, f.current, f.controller.signal)).toBeUndefined();
  expect(f.fetch).not.toHaveBeenCalled();
  console.log("Synthetic private review prompt comparison", JSON.stringify(sizes));
});

describe("private Substrate evidence-only Responses authority", () => {
  it("reads past the initial prompt on OAuth without accepting an actor continuation", async () => {
    const f = await fixture("oauth");
    f.version.diffs[1]!.diff += "\n" + "+padding\n".repeat(22_000) + "+late implementation";
    f.version.diffs.push({ old_path: "docs/文.md", new_path: "docs/文.md", diff: "" });
    f.binding.inputSha256 = null;
    const next = (await f.resolver.prompt(f.binding, f.current, f.controller.signal))!;
    f.binding.inputSha256 = next.inputSha256;
    expect(Buffer.byteLength(next.prompt)).toBeGreaterThan(100 * 1024);
    expect(next.prompt.includes("late implementation")).toBe(false);
    const text = JSON.stringify({ review_read: [{ tool: "read_diff", path: "other.ts", start: 22004 },
      { tool: "read_diff", start: 4, end: 4 }, { tool: "read_diff", path: "docs/文.md", start: 4 }] });
    f.fetch.mockResolvedValueOnce(new Response(responseStream(text, f.binding.model), { headers: { "content-type": "text/event-stream" } }));
    const result = await f.send({ ...f.payload, input: next.prompt });
    expect(await new Response(result?.stream).text()).toBe("synthetic output");
    expect(f.consume).toHaveBeenCalledOnce();
    const continuation = String(f.fetch.mock.calls[1]?.[1]?.body);
    expect(Buffer.byteLength(JSON.parse(continuation).input[0].content[0].text)).toBeLessThanOrEqual(128 * 1024);
    expect(continuation.includes("22004: +late implementation")).toBe(true);
    expect(continuation.includes("4: +raw line")).toBe(true);
    expect(continuation.includes("4: +quoted path")).toBe(true);
  });

  it("stops a read batch when the owner's project access expires", async () => {
    const f = await fixture("oauth");
    f.fetch.mockImplementationOnce(async () => {
      f.membership.mockResolvedValue(10);
      const text = JSON.stringify({ review_read: [{ tool: "list_changed_files" }] });
      return new Response(responseStream(text, f.binding.model), { headers: { "content-type": "text/event-stream" } });
    });
    await expect(f.send()).rejects.toThrow("Review access revoked");
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it.each(["oauth", "apikey"] as const)("binds %s to the selection and complete PR snapshot at the frozen destination", async method => {
    const f = await fixture(method);
    const { prompt, inputSha256 } = f.input;
    expect(prompt).toContain("Project glossary");
    expect(prompt).toContain("in English");
    expect(prompt).toContain("selected-side");
    expect(prompt).toContain("old-side");
    expect(prompt).toContain("other.ts");
    expect(prompt).not.toMatch(/not-sent|synthetic-key/);
    expect(inputSha256).toBe(createHash("sha256").update(prompt).digest("hex"));
    const result = await f.send();
    expect(await new Response(result?.stream).text()).toBe("synthetic output");
    expect(f.consume).toHaveBeenCalledOnce();
    expect(f.fetch).toHaveBeenCalledOnce();
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    if (method === "oauth") {
      expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(headers.get("authorization")).toBe("Bearer synthetic-access");
      expect(headers.get("chatgpt-account-id")).toBe("synthetic-account");
      expect(body).toEqual({ model: f.binding.model, store: false, stream: true, instructions: expect.any(String), tools: [],
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }] });
    } else {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(headers.get("authorization")).toBe("Bearer synthetic-key");
      expect(headers.has("chatgpt-account-id")).toBe(false);
      expect(body).toEqual(f.payload);
      expect(f.getAuthorization).not.toHaveBeenCalled();
    }
  });

  it.each(["oauth", "apikey"] as const)("rechecks the %s owner and uses only the ordered direction grant", async method => {
    const f = await fixture(method);
    const directions = ["Narrow to concurrency", "Only explain retries"];
    const consume = vi.fn(async () => directions as string[] | undefined);
    const ask = () => f.resolver.directedResponses(f.binding, f.current, consume, f.controller.signal);
    f.membership.mockResolvedValueOnce(0);
    expect(await ask()).toBeUndefined();
    expect(consume).not.toHaveBeenCalled();
    f.current.mockResolvedValueOnce(false);
    await expect(ask()).rejects.toThrow("AX /ask merge request generation or task claim changed");
    expect(consume).not.toHaveBeenCalled();
    consume.mockResolvedValueOnce(undefined);
    expect(await ask()).toBeUndefined();
    expect(f.fetch).not.toHaveBeenCalled();
    const response = await ask();
    expect(await new Response(response?.stream).text()).toBe("synthetic output");
    expect(f.fetch).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(f.fetch.mock.calls[0]![1]?.body));
    expect(payload.input).toEqual([f.input.prompt, ...directions].map(text => ({
      type: "message", role: "user", content: [{ type: "input_text", text }],
    })));
    expect(payload.model).toBe(f.binding.model);
    expect(payload.store).toBe(false);
    expect(payload.previous_response_id).toBeUndefined();
    expect(payload.tools ?? []).toEqual([]);
  });

  it.each(["oauth", "apikey"] as const)("binds private images to a single %s model request", async method => {
    const f = await fixture(method);
    const data = Buffer.from("89504e470d0a1a0a8800", "hex").toString("base64");
    const images = parseReviewQuestionImages([{ mimeType: "image/png", data }])!;
    const binding = { ...f.binding, images, inputSha256: null as string | null };
    const input = (await f.resolver.prompt(binding, f.current, f.controller.signal))!;
    expect(input.prompt).toContain(images[0]!.sha256);
    expect(input.prompt).not.toContain(data);
    expect(input.inputSha256).not.toBe(f.input.inputSha256);
    binding.inputSha256 = input.inputSha256;
    const body = { ...f.payload, input: input.prompt };
    const send = (bound: typeof binding) =>
      f.resolver.responses(bound, body, f.current, f.consume, f.controller.signal);
    expect(await send({ ...binding, images: [] })).toBeUndefined();
    expect(f.consume).not.toHaveBeenCalled();
    expect(await send(binding)).toBeDefined();
    expect(f.consume).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(f.fetch.mock.calls[0]![1]!.body));
    expect(payload.input).toEqual([{ type: "message", role: "user", content: [
      { type: "input_text", text: input.prompt },
      { type: "input_image", image_url: "data:image/png;base64," + data },
    ] }]);
    expect(payload.store).toBe(false);
  });

  it.each(["oauth", "apikey"] as const)("rejects %s changes, previous turns, tools and additional input before grant consumption", async method => {
    const f = await fixture(method);
    for (const patch of [{ store: true }, { model: "other" }, { input: f.payload.input + "!" }, { tools: [] },
      { conversation: "hidden" }, { previous_response_id: "other" }, { instructions: "other" }, { metadata: {} }]) {
      expect(await f.send({ ...f.payload, ...patch })).toBeUndefined();
    }
    f.version.diffs[1]!.diff += "-changed";
    expect(await f.send()).toBeUndefined();
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(["membership", "owner", "session", "deadline", "privacy", "worker", "invalidGrant", "cancel"] as const)(
    "stops when %s changes before upstream", async reason => {
      const f = await fixture("oauth");
      if (reason === "membership") f.membership.mockResolvedValue(10);
      if (reason === "owner") f.credential.ownerGitlabUserId++;
      if (reason === "session") f.user.accessTokenExpiresAt = new Date(0).toISOString();
      if (reason === "deadline") f.binding.deadline = new Date(0).toISOString();
      if (reason === "privacy") delete f.task.privateReviewQuestion;
      if (reason === "worker") f.task.runOwner = "other";
      if (reason === "invalidGrant") f.consume.mockResolvedValue(false);
      if (reason === "cancel") f.consume.mockImplementation(async () => { f.controller.abort(); return true; });
      expect(await f.send()).toBeUndefined();
      expect(f.fetch).not.toHaveBeenCalled();
      // Only this cancellation happens *after* the atomic grant succeeded.
      expect(f.refusal.mock.calls).toEqual(reason === "cancel" ? [["cancelled"]] : []);
      expect(f.record).not.toHaveBeenCalled();
    });

  it.each([
    ["oauth", 429, "model_limit", "upstream_limit"],
    ["oauth", 404, "model_http", "upstream_request"],
    ["oauth", 403, "model_http", "upstream_auth"],
    ["apikey", 503, "model_http", undefined],
    ["apikey", 401, "model_key", undefined],
  ] as const)("records only the fixed category for a rejected %s model request (%i)", async (method, status, reason, diagnostic) => {
    const f = await fixture(method);
    f.fetch.mockResolvedValueOnce(new Response("private model detail", { status, headers: { "retry-after": status === 429 ? "unknown" : "5" } }));
    expect(await f.send()).toBeUndefined();
    expect(f.record.mock.calls).toEqual([[reason]]);
    expect(f.refusal.mock.calls).toEqual(diagnostic ? [[diagnostic]] : []);
  });

  it.each(["oauth", "apikey"] as const)("distinguishes explicit model denial from a generic %s refusal", async method => {
    const f = await fixture(method);
    f.fetch.mockResolvedValueOnce(Response.json({ error: {
      message: "You do not have access to this model. Private provider detail",
    } }, { status: 403 }));
    expect(await f.send()).toBeUndefined();
    expect(f.record.mock.calls).toEqual([["model_access"]]);
  });

  it("keeps safe 429 advice without retrying a consumed private request", async () => {
    const f = await fixture("oauth");
    const retryAt = new Date(Date.now() + 60_000).toUTCString();
    f.getAuthorization.mockResolvedValue({ bearer: "synthetic-access", accountId: "87231" });
    f.fetch.mockResolvedValueOnce(new Response("private detail", {
      status: 429, headers: { "retry-after": retryAt, "retry-after-ms": "87231" },
    }));
    expect(await f.send()).toBeUndefined();
    expect(f.record.mock.calls).toEqual([[{ modelFailure: "model_limit", rateLimitRetryAt: new Date(retryAt).toISOString() }]]);
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["timeout", "cancel"])("distinguishes a model deadline from caller cancellation (%s)", async mode => {
    const f = await fixture("apikey");
    f.fetch.mockImplementationOnce(async () => {
      f.controller.abort(mode === "timeout" ? new DOMException("", "TimeoutError") : undefined);
      throw f.controller.signal.reason;
    });
    await expect(f.send()).rejects.toMatchObject({ name: mode === "timeout" ? "TimeoutError" : "AbortError" });
    expect(f.record.mock.calls).toEqual(mode === "timeout" ? [["timeout"]] : []);
  });

  it("does not relay upstream failure details or follow redirects", async () => {
    const f = await fixture("apikey");
    f.fetch.mockResolvedValue(new Response("upstream detail", { status: 302, headers: { location: "https://example.invalid" } }));
    expect(await f.send()).toBeUndefined();
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.record).not.toHaveBeenCalled();
  });
});

describe("generic private OAuth Responses are validated before the CLI sees any bytes", () => {
  const answer = "synthetic 回答";
  const model = "review";
  const wire = responseStream(answer, model);
  const [created, added, finished, terminal] = wire.split("\n\n");
  const base = { output_index: 0, content_index: 0, item_id: "msg_fixture" };
  function frame(type: string, fields: object = {}) {
    return "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields });
  }
  const extra = [
    ": keepalive",
    frame("codex.response.metadata", { data: "private metadata" }),
    created,
    frame("response.output_item.added", { item: { type: "reasoning", summary: ["private thought"] } }),
    frame("response.reasoning_summary_text.delta", { delta: "private thought" }),
    frame("response.output_item.done", { item: { type: "reasoning" } }),
    added,
    frame("response.content_part.added", { ...base, part: { type: "output_text", text: "" } }),
    frame("response.output_text.delta", { ...base, delta: answer }),
    frame("response.output_text.done", { ...base, text: answer }),
    frame("response.content_part.done", { ...base, part: { type: "output_text", text: answer } }),
    finished, terminal, "data: [DONE]", "",
  ].join("\n\n");
  it.each([undefined, "TEXT/PLAIN; charset=utf-8", "application/octet-stream"])(
    "accepts fragmented complete CLI evidence only (%s)", async media => {
      const f = await fixture("oauth");
      const bytes = Buffer.from(extra.replaceAll("\n", "\r\n"));
      f.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3));
          controller.close();
        },
      }), { headers: media ? { "content-type": media } : {} }));
      const result = await f.send();
      expect(f.refusal).not.toHaveBeenCalled();
      expect(result?.contentType).toBe("text/event-stream");
      const projected = await new Response(result?.stream).text();
      expect(projected).not.toMatch(/metadata|reasoning|thought|synthetic-access/);
      expect(projected).toContain(answer);
      const events = (value: string) => value.split("\n").filter(line => line.startsWith("event:"));
      expect(events(projected)).toEqual(events(wire));
      expect(f.consume).toHaveBeenCalledOnce();
      expect(f.fetch).toHaveBeenCalledOnce();
    });

  const delta = (sequence: number, value: string) =>
    frame("response.output_text.delta", { ...base, delta: value, sequence_number: sequence });
  const withFragments = (...fragments: string[]) => [created, added, ...fragments, finished, terminal, ""].join("\n\n");
  it("deduplicates only identical numbered text frames before validating the complete answer", async () => {
    const f = await fixture("oauth");
    const replay = withFragments(delta(5, "好"), delta(6, "好"), delta(5, "好")).replaceAll(answer, "好好");
    f.fetch.mockResolvedValueOnce(new Response(replay));
    const projected = await new Response((await f.send())?.stream).text();
    expect(projected).toContain("好好");
    expect(projected).not.toMatch(/sequence_number|response\.output_text\.delta/);
    expect(f.refusal).not.toHaveBeenCalled();
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it("drops the CLI model header only in documented control envelopes and requires the same final message", async () => {
    const f = await fixture("oauth");
    const control = frame("response.metadata", { response_id: "resp_fixture", sequence_number: 1,
      metadata: { note: "discard" }, headers: { "OpenAI-Model": "discard" } });
    f.fetch.mockResolvedValueOnce(new Response(control + "\n\n" +
      wire.replaceAll('"object"', '"headers":{"openai-model":"discard"},"object"')));
    const body = await new Response((await f.send())?.stream).text();
    expect(body).toContain(answer);
    expect(body).not.toMatch(/discard|metadata|headers|openai-model/i);
    expect(f.refusal).not.toHaveBeenCalled();
  });

  const meta = (attrs: object) => frame("response.metadata", attrs) + "\n\n" + wire;
  it.each([
    ["header_shape", meta({ headers: { "untrusted-detail": "discard" } })],
    ["header_shape", meta({ headers: { "OpenAI-Model": ["discard"] } })],
    ["header_scope", meta({ metadata: { headers: { "openai-model": "discard" } } })],
    ["echo", meta({ headers: { "OpenAI-Model": "synthetic-account" } })],
    ["echo", meta({ metadata: { note: "synthetic-access" } })],
    ["protected", meta({ headers: { authorization: "untrusted-detail" } })],
    ["control", meta({ response: { id: "resp_fixture" } })],
    ["identity", meta({ response_id: "resp_other" })],
    ["tool", meta({ metadata: { type: "function_call" } })],
    ["provider_error", meta({ error: "secret-upstream-text" })],
    ["event", frame("secret-upstream-event") + "\n\n" + wire],
    ["tail", wire + frame("response.metadata") + "\n\n"],
    ["stored", wire.replace('"model"', '"store":true,"model"')],
    ["state", wire.replace('"status":"completed"', '"status":"failed"')],
    ["chain", wire.replace('"model"', '"previous_response_id":"resp_other","model"')],
    ["message_reference", wire.replace("msg_fixture", "msg_other")],
    ["fragment_reference", extra.replace('"content_index":0', '"content_index":1')],
    ["text_mismatch", extra.replace(answer, "another")],
    ["text_mismatch", withFragments(delta(4, "synthetic "), delta(4, "回答"))],
    ["text_mismatch", withFragments(delta(4, "synthetic "), delta(4, "synthetic "))],
    ["text_mismatch", withFragments(delta(4, answer), delta(5, answer))],
    ["fragment_reference", withFragments(delta(4, answer), delta(4, answer).replace("msg_fixture", "msg_elsewhere"))],
    ["output_mismatch", wire.replace(answer, "another")],
    ["truncated", wire.trimEnd()],
    ["upstream_auth", "private rejection", 403],
    ["upstream_request", "private rejection", 400],
    ["upstream_limit", "private rejection", 429],
    ["upstream_server", "private rejection", 502],
    ["mime", "private rejection", 200, "text/html"],
    ["body_missing", null, 204],
  ] as [string, string | null, number?, string?][])("reports one fixed refusal (%s) after consumption", async (reason, body, status = 200, mime = "text/plain") => {
    const f = await fixture("oauth");
    f.fetch.mockResolvedValueOnce(new Response(body, { status, headers: { "content-type": mime } }));
    expect(await f.send()).toBeUndefined();
    expect(f.refusal.mock.calls).toEqual([[reason]]);
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.consume).toHaveBeenCalledOnce();
  });

  it("does not expose upstream exceptions or change failure handling if reporting fails", async () => {
    const f = await fixture("oauth");
    f.fetch.mockRejectedValueOnce(new Error("private details"));
    f.refusal.mockImplementationOnce(() => { throw new Error("diagnostic failure"); });
    await expect(f.send()).rejects.toThrow("private details");
    expect(f.refusal.mock.calls).toEqual([["transport"]]);
    expect(f.record).not.toHaveBeenCalled();
  });

  it("resolves a read from an output item when the terminal event omits output", async () => {
    const f = await fixture("oauth");
    const item = { type: "message", role: "assistant", content: [{ type: "output_text",
      text: JSON.stringify({ review_read: [{ tool: "list_changed_files" }] }) }] };
    f.fetch.mockResolvedValueOnce(new Response(frame("response.output_item.done", { item }) + "\n\n" +
      frame("response.completed", { response: { id: "resp_bound" } }) + "\n\n"));
    expect(await new Response((await f.send())?.stream).text()).toBe("synthetic output");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.consume).toHaveBeenCalledOnce();
  });

  it("accepts the v0.174 minimal completed stream and never promotes commentary", async () => {
    const f = await fixture("oauth");
    const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] };
    const minimal = frame("response.output_item.done", { item }) + "\n\n" +
      frame("response.completed", { response: { id: "resp_bound" } }) + "\n\n";
    const commentary = frame("response.output_item.done", { item: { ...item, phase: "commentary",
      content: [{ type: "output_text", text: "not final" }] } });
    f.fetch.mockResolvedValueOnce(new Response(commentary + "\n\n" + minimal));
    const result = await f.send();
    expect(await new Response(result?.stream).text()).toBe(minimal);
  });

  it.each([
    ["invalid UTF-8", Buffer.concat([Buffer.from(wire), Buffer.of(255)])],
    ["limit", " ".repeat(1024 * 1024) + wire],
    ["plain prefix", "error\n\n" + wire],
    ["JSON error", 'data: {"error":"denied"}\n\n' + wire],
    ["invalid json", "data: {\n\n" + wire],
    ["bad ID", wire.replaceAll("resp_fixture", "unbound")],
    ["wrong terminal", wire.replace("response.completed", "response.created")],
    ["response swap", wire.replace("resp_fixture", "resp_swapped")],
    ["message swap", wire.replace("msg_fixture", "msg_swapped")],
    ["truncated", wire.trimEnd()],
    ["no terminal", wire.slice(0, wire.indexOf("event: response.completed"))],
    ["terminal alone", terminal + "\n\n"],
    ["commentary alone", wire.replaceAll('"role"', '"phase":"commentary","role"')],
    ["unfinished", wire.replaceAll('"object"', '"end_turn":false,"object"')],
    ["incomplete", wire.replaceAll('"status":"completed"', '"status":"incomplete"')],
    ["mismatched answer", wire.replace(answer, "another")],
    ["mismatched delta", extra.replace(answer, "another")],
    ["error after completion", wire + frame("response.failed") + "\n\n"],
    ["trailing unknown", wire + "<html>"],
    ["extra event", wire + terminal + "\n\n"],
    ["early end", "data: [DONE]\n\n" + wire],
    ["tool", wire.replaceAll('"type":"message"', '"type":"function_call"')],
    ["tool side effect", wire.replace("event: response.completed", frame("response.function_call_arguments.delta") + "\n\nevent: response.completed")],
    ["extra authorization", wire.replace('"role"', '"authorization":"private","role"')],
    ["provider bearer", wire.replaceAll(answer, "synthetic-access")],
    ["provider account", wire.replaceAll(answer, "synthetic-account")],
    ["secret escaped", wire.replaceAll(answer, "synthetic-\\u0061ccess")],
    ["invalid consent", wire.replace('"model"', '"store":true,"model"')],
    ["failure status", wire, "text/plain", 502],
    ["redirection", wire, "text/plain", 307],
    ["HTML", wire, "text/html"],
    ["unknown type", wire, "application/unknown"],
    ["JSON", wire, "application/json"],
  ] as [string, string | Buffer<ArrayBuffer>, string?, number?][])("returns no actor data for %s", async (_, bytes, mime = "text/plain", status = 200) => {
    const f = await fixture("oauth");
    f.fetch.mockResolvedValueOnce(new Response(bytes, { status, headers: { "content-type": mime } }));
    expect(await f.send()).toBeUndefined();
    expect(f.consume).toHaveBeenCalledOnce();
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it("does not reinterpret API key responses or release a disconnected prefix", async () => {
    const api = await fixture("apikey");
    api.fetch.mockResolvedValueOnce(new Response(wire));
    expect(await api.send()).toBeUndefined();
    expect(api.refusal).not.toHaveBeenCalled();
    const f = await fixture("oauth");
    f.fetch.mockImplementationOnce(async () => new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(Buffer.from(wire));
        queueMicrotask(() => f.controller.abort());
      },
    })));
    expect(await f.send()).toBeUndefined();
    expect(f.refusal.mock.calls).toEqual([["cancelled"]]);
    expect(f.fetch).toHaveBeenCalledOnce();
  });
});

it("binds the approved turn to exactly one ephemeral Actor, forwards a fixed OAuth request and stages only in memory", async () => {
  const runId = randomUUID(), taskId = randomUUID(), headSha = "a".repeat(40);
  const actor = { name: substrateActorName(runId), atespace: "pilot" };
  const actorUid = randomUUID();
  const run = {
    actor, taskId, runId, targetSha: headSha, progress: { actorUid, state: "running" as const },
    actorTemplate: { ...actor, name: "evidence" }, templateVersion: "trusted", revision: 2, planHash: "plan",
  };
  const turns = createLiveAnswerBridge({ get: async id => id === runId ? run : undefined });
  const f = await fixture("oauth", turns);
  const prompt = "synthetic approved terminal context";
  const inputSha256 = createHash("sha256").update(prompt).digest("hex");
  const input = vi.fn(async () => prompt);
  const stage = vi.fn(async (_digest: string, answer: string | null) => answer === "public answer");
  let claimed = false;
  const unregister = turns.register({
    attempt: { runId, taskId, runOwner: "owner", scope: {
      taskId: "source", sessionId: randomUUID(), projectId: 1001, mergeRequestIid: 46, generation: 8, headSha,
      credentialId: "fixture", gitlabUserId: 42, approvalId: randomUUID(), noteId: 1, noteDigest: "b".repeat(64),
    } },
    inputSha256, input, stage, deadline: f.binding.deadline, signal: f.controller.signal,
    consume: async digest => {
      if (claimed || digest !== inputSha256) return false;
      claimed = true;
      return true;
    },
  });
  const issuer = "https://idp.example.test";
  const signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const proof = generateKeyPairSync("ed25519");
  const publicKey = proof.publicKey.export({ format: "jwk" }).x!;
  const now = Math.floor(Date.now() / 1000);
  const encode = (object: unknown) => Buffer.from(JSON.stringify(object)).toString("base64url");
  const jwt = encode({ alg: "ES256", typ: "JWT" }) + "." + encode({
    sub: "actor/pilot/" + actor.name, iss: issuer, aud: [PRIVATE_QUESTION_AUDIENCE], iat: now, exp: now + 90, nbf: now - 5,
    "actor.ate.dev": { atespace: actor.atespace, actorName: actor.name, actorUID: actorUid },
  });
  const authorization = "Bearer " + jwt + "." +
    sign("sha256", Buffer.from(jwt), { key: signing.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  const app = Fastify();
  const store = { read: vi.fn(async () => undefined), bind: vi.fn(async () => false), recordModelFailure: vi.fn(async () => false),
    consume: vi.fn(async () => false), stage: vi.fn(async () => false) };
  registerPrivateQuestionIntake(app, { issuer, store, turns, access: f.resolver }, async () => signing.publicKey);
  const route = "/internal/substrate/private-question";
  const boot = (key = publicKey) => app.inject({ method: "POST", url: route + "/input", headers: { authorization }, payload: { publicKey: key } });
  const signed = (kind: "responses" | "result", data: unknown, uid = actorUid) => {
    const payload = JSON.stringify(data);
    const domain = "ci-agent.substrate.private-question." + kind + ".v1\n" + runId + "\n" + uid + "\n";
    const signature = sign(null, Buffer.concat([Buffer.from(domain), createHash("sha256").update(payload).digest()]), proof.privateKey);
    return app.inject({ method: kind === "responses" ? "POST" : "PUT", url: route + "/" + runId + "/" + kind, payload,
      headers: { authorization, "content-type": "application/json", "x-ci-agent-signature": signature.toString("base64url") } });
  };
  try {
    run.targetSha = "b".repeat(40);
    expect((await boot()).statusCode).toBe(404);
    expect(input).not.toHaveBeenCalled();
    run.targetSha = headSha;
    const first = await boot();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ runId, prompt, actorUid, inputSha256, method: "oauth" });
    expect((await boot(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!)).statusCode).toBe(403);
    const body = { input: prompt, model: first.json().model, store: false };
    const result = { inputSha256, status: "completed", answer: "public answer" };
    expect((await signed("result", result)).statusCode).toBe(409);
    expect((await signed("responses", body, randomUUID())).statusCode).toBe(404);
    expect((await signed("responses", { ...body, input: "different" })).statusCode).toBe(403);
    expect((await signed("responses", { ...body, store: true })).statusCode).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await signed("responses", body)).statusCode).toBe(200);
    expect((await signed("responses", body)).statusCode).toBe(409);
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(f.fetch.mock.calls[0]![1]?.body))).toMatchObject({ store: false, stream: true, tools: [] });
    run.progress.actorUid = randomUUID();
    expect((await signed("result", result)).statusCode).toBe(404);
    expect(stage).not.toHaveBeenCalled();
    run.progress.actorUid = actorUid;
    expect((await signed("result", result)).statusCode).toBe(204);
    expect((await signed("result", result)).statusCode).toBe(204);
    expect((await signed("result", { ...result, answer: "other" })).statusCode).toBe(409);
    expect(store.bind).not.toHaveBeenCalled();
    expect(store.consume).not.toHaveBeenCalled();
    expect(store.stage).not.toHaveBeenCalled();
    unregister();
    expect((await signed("result", result)).statusCode).toBe(404);
  } finally {
    unregister();
    await app.close();
  }
});
