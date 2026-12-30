import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import * as dockerEvidence from "../../packages/runner/src/docker-private-evidence.ts";
import Fastify from "fastify";
import { expect, vi } from "vitest";

import { loadConfig } from "../../apps/server/src/config.ts";
import { registerRequestGuards } from "../../apps/server/src/http/request-guards.ts";
import { isReviewViewQuestionReaderPost, registerReviewViewQuestionRoutes } from "../../apps/server/src/modules/review-view/http/questions.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { PRIVATE_QUESTION_AUDIENCE } from "../../apps/server/src/modules/review-view/substrate-question-intake.ts";
import type { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { projectCapacityDelay } from "../../apps/server/src/project-capacity.ts";
import type { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { createEnforceWorker } from "./enforce-worker.ts";
import { responseStream } from "./codex-responses-fixture.mjs";

type Composition = Parameters<typeof composePrivateReviewQuestions>[0];

// Only Docker itself is replaced. The normal claim, prompt digest, local
// socket relay, authorization and receipt still run against the test database.
const privateQuestionRunner: typeof dockerEvidence.runDockerPrivateEvidence = async (runtime, input) => {
  const relay = runtime.stateless;
  if (!relay || !runtime.authorizeResponses) throw new Error("Expected a stateless question");
  const identity = { backend: "docker" as const, taskId: input.taskId, attemptId: input.attemptId, imageId: runtime.image,
    containerId: createHash("sha256").update(input.taskId).digest("hex"),
    inputSha256: createHash("sha256").update(input.prompt).digest("hex") };
  if (!await input.claimContainer(identity)) throw new Error("Question claim rejected");
  const grant = await runtime.authorizeResponses(identity, input.signal ?? AbortSignal.timeout(5_000));
  if (!grant) throw new Error("Question grant rejected");
  try {
    await new Promise<void>((resolve, reject) => {
      const call = request({ socketPath: relay.socketPath, path: "/v1/responses", method: "POST", signal: input.signal,
        headers: { authorization: "Bearer " + grant.bearer, "content-type": "application/json" } }, response => {
        response.once("error", reject);
        response.once("end", () => response.statusCode === 200 ? resolve() : reject(new Error("Relay rejected input")));
        response.resume();
      });
      call.once("error", reject);
      call.end(JSON.stringify({ model: relay.model, input: input.prompt, store: false }));
    });
    return { answer: "viewer-only answer", receipt: { ...identity, removed: true, exitCode: 0 } };
  } finally { await grant.revoke(); }
};

export async function exercisePrivateQuestion(db: Composition["db"], store: PrismaTaskStore, runs: PrismaActorRunStore,
  mode: "oauth" | "steer" | "browser" | "apikey" | "revoked" | "disabled" | "docker-apikey" | "docker-oauth" | "docker-language" | "substrate-language",
  rejection?: { status: 401 | 429; reason: string }) {
  const docker = mode === "docker-apikey" || mode === "docker-oauth" || mode === "docker-language";
  const method = mode === "oauth" || mode === "steer" || mode === "browser" || mode === "docker-oauth" ? "oauth" : "apikey";
  const project = { id: 7, pathWithNamespace: "sample/review" };
  const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const mr = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha };
  await store.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
  const producer = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest,
    generation: 1, headSha, payload: docker ? { runnerRoute: "docker" } : { runnerSubstrateReview: true } });
  await store.updateTask(producer.id, { status: "COMPLETED" });
  const { view } = await store.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id, diff: {
    headSha, baseSha, startSha, truncated: false, files: [{
      fileId: "f", oldPath: "a.ts", newPath: "a.ts", change: "modified", binary: false, generated: false,
      additions: 1, deletions: 1, truncated: false, oldLineCount: 1, newLineCount: 1, hunks: [{
        hunkId: "h", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: "",
        lines: [{ kind: "del", oldLine: 1, text: "old" }, { kind: "add", newLine: 1, text: "selected(item);" }],
      }],
    }],
  } });
  const user = { id: 31, username: "owner", scopes: ["read_api"], accessToken: "synthetic-login",
    accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const version = { id: 9, merge_request_id: 306, state: "collected", head_commit_sha: headSha,
    base_commit_sha: baseSha, start_commit_sha: startSha, diffs: [
      { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-old\n+selected(item);" },
      { old_path: "other.ts", new_path: "other.ts", diff: "@@ -1 +1,2 @@\n-old\n+unrelated();\n+function selected(item) { return { query: { name: item.name } }; }" },
    ] };
  let access = 30;
  let discussionVersion = 0;
  const gitlab: Composition["gitlab"] = {
    asUser: () => ({
      downloadProjectFileRaw: async (id: number, file: string, sha: string) => {
        if (id !== project.id || file !== "unchanged.ts" || sha !== headSha) throw new Error("Wrong revision");
        return { body: new Response("omitted before\nexport const symbol = route.query.name;\nomitted after").body };
      },
      searchReviewCode: async () => [{ path: "unchanged.ts", startLine: 2 }],
      getProject: async () => ({ id: 7, path_with_namespace: project.pathWithNamespace }),
      getMergeRequest: async () => ({ id: 306, iid: 3, project_id: 7, source_project_id: 7, state: "opened",
        sha: headSha, source_branch: "feature", target_branch: "main",
        diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: headSha } }),
      listMergeRequestContextPages: async () => ({ discussions: [], notes: [{
        id: 1, project_id: 7, noteable_id: 306, noteable_iid: 3, noteable_type: "MergeRequest",
        system: false, internal: false, body: "Discussion revision " + ++discussionVersion,
      }] }),
      listMergeRequestDiffVersions: async () => [version], getMergeRequestDiffVersion: async () => version,
    }) as unknown as ReturnType<Composition["gitlab"]["asUser"]>,
    projectAccess: async () => access,
  };
  const credential = await store.createCredential({ agent: "codex", method, label: "project",
    ownerGitlabUserId: mode === "docker-language" ? user.id : 51, ownerUsername: "maintainer" });
  const binding = await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
    targetKind: "project", targetRef: "7", boundByUserId: credential.ownerGitlabUserId });
  await store.upsertRunPreference({ scopeKind: "project", scopeRef: "7" }, { perAgent: { codex: { model: "project-model" } } });
  const root = await mkdtemp(path.join(tmpdir(), "ask-private-"));
  const browser = mode === "browser" ? (await import("./private-browser-turn.ts")).browserTurn(root) : undefined;
  const app = Fastify();
  const inspect = vi.spyOn(dockerEvidence, "inspectPrivateDockerQuestionImage").mockResolvedValue("sha256:" + "d".repeat(64));
  try {
    const config = { ...loadConfig({ RUNNER_IMAGE: "runner:fixture" }), workspaceRoot: root, credentialsRoot: root, runnerBackend: "docker" as const };
    if (browser) {
      config.gitlabUserTokenEncryptionKey = randomBytes(32).toString("base64");
      await mkdir(path.join(root, "workspace"));
    }
    await mkdir(path.join(root, credential.id), { mode: 0o700 });
    await writeFile(path.join(root, credential.id, "auth.json"), JSON.stringify(method === "apikey"
      ? { OPENAI_API_KEY: "synthetic-key" }
      : { last_refresh: new Date().toISOString(), tokens: { access_token: "synthetic-owner", refresh_token: "synthetic-renew" } }),
    { mode: 0o600 });
    let askForCode = mode === "docker-language" || mode === "substrate-language";
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      if (rejection) return Response.json({ error: { message: "synthetic-private-detail" } }, { status: rejection.status });
      if (browser) return browser.upstream(_init);
      if (mode === "docker-oauth") return new Response(responseStream("viewer-only answer", "gpt-6.2-sol"),
        { headers: { "content-type": "text/event-stream" } });
      if (askForCode) {
        askForCode = false;
        const text = JSON.stringify({ review_read: [
          { tool: "list_changed_files" }, { tool: "read_diff", path: "other.ts", start: 3 },
          { tool: "search_code", query: "symbol" }, { tool: "read_file", path: "unchanged.ts", start: 2, end: 2 },
        ] });
        return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
      }
      return new Response("synthetic-wire", { headers: { "content-type": method === "oauth" ? "text/event-stream" : "application/json" } });
    });
    const issuer = "https://issuer.example.test";
    const signer = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const observed: number[] = [];
    const composition = await composePrivateReviewQuestions({
      db, userAuth: { enabled: true, authenticateUserId: async () => user }, gitlab,
      docker: { store, config, modelUpstream: { fetch, redactionSecrets: [] }, credentialGitLab: {
        getUser: async () => ({ state: "active" }), getProjectMemberAll: async () => ({ access_level: 40 }),
        getGroupMemberAll: async () => undefined,
      } },
      substrate: mode === "disabled" ? undefined : { issuer, project, async execute({ runId, taskId, targetSha, assertLive, settle }) {
        await assertLive();
        const actor = { atespace: "private", name: "question-" + taskId, uid: randomUUID() };
        await runs.reserve({ actor, runId, taskId, targetSha, planHash: "fixture", templateVersion: "fixture",
          actorTemplate: { atespace: actor.atespace, name: "test" } });
        await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
        const now = Math.floor(Date.now() / 1000);
        const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
        const message = encode({ alg: "ES256", typ: "JWT" }) + "." + encode({
          iss: issuer, aud: [PRIVATE_QUESTION_AUDIENCE], iat: now, nbf: now - 5, exp: now + 300,
          sub: "actor/private/" + actor.name, "actor.ate.dev": { atespace: actor.atespace, actorName: actor.name, actorUID: actor.uid },
        });
        const token = message + "." + sign("sha256", Buffer.from(message), {
          key: signer.privateKey, dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
        const keys = generateKeyPairSync("ed25519");
        const url = "/internal/substrate/private-question";
        const boot = await app.inject({ method: "POST", url: url + "/input",
          headers: { ...headers, ...(mode === "oauth" ? {} : { "x-ci-agent-private-control": "steer-v1" }) },
          payload: { publicKey: keys.publicKey.export({ format: "jwk" }).x! } });
        observed.push(boot.statusCode);
        const { model, prompt, inputSha256 } = boot.json();
        expect(boot.json().control).toBe(mode === "steer" || browser ? "steer-v1" : undefined);
        if (mode === "revoked") access = 10;
        async function send(kind: "responses" | "result" | "direction", data: unknown) {
          const payload = JSON.stringify(data);
          const bytes = Buffer.concat([
            Buffer.from(`ci-agent.substrate.private-question.${kind}.v1\n${runId}\n${actor.uid}\n`),
            createHash("sha256").update(payload).digest(),
          ]);
          const signature = sign(null, bytes, keys.privateKey).toString("base64url");
          const response = await app.inject({ method: kind === "result" ? "PUT" : "POST", payload,
            url: url + "/" + runId + "/" + kind, headers: { ...headers, "x-ci-agent-signature": signature } });
          observed.push(response.statusCode);
          return response;
        }
        if (browser) {
          await browser.actor(boot.json(), send).catch(error => { browser.fail(error); throw error; });
          await settle();
          return;
        }
        const body = { model, input: prompt, store: false };
        await send("responses", body);
        if (mode === "revoked") return;
        if (rejection) {
          await send("result", { status: "failed", inputSha256 });
          await settle();
          return;
        }
        await send("responses", body);
        if (mode === "steer") {
          const ownerUrl = "/api/review-views/" + view.id + "/questions";
          const list = async () => (await app.inject({ method: "GET", url: ownerUrl, headers: { viewer: "31" } })).json().questions[0];
          const row = await list();
          expect(row).toMatchObject({ status: "RUNNING", canSteer: true });
          const direct = (viewer: string) => app.inject({ method: "POST", url: ownerUrl + "/" + row.id + "/steer",
            headers: { viewer, origin: "https://console.example.test" }, payload: {
              baseSha, headSha, startSha, viewTaskId: producer.id, requestId: randomUUID(), text: "Focus on ordering",
            } });
          expect((await direct("32")).statusCode).toBe(409);
          expect((await direct("31")).statusCode).toBe(202);
          expect((await list()).canSteer).toBeUndefined();
          const fields = { sequence: 1, inputSha256 };
          const { ticket } = (await send("direction", { ...fields, op: "poll" })).json();
          const claim = { ...fields, ticket };
          expect((await send("direction", { ...claim, op: "take" })).json()).toMatchObject({
            text: "Focus on ordering", runId, actorUid: actor.uid, kind: "steer", ...fields,
          });
          await send("direction", { ...claim, op: "confirm" });
          await send("direction", { ...claim, op: "model" });
          await send("direction", { ...claim, op: "model" });
          expect((await list()).canSteer).toBe(true);
          await send("result", { status: "completed", answer: "stale", inputSha256 });
        }
        await send("result", { status: "completed", answer: "viewer-only answer", inputSha256,
          ...(mode === "steer" ? { applied: 1 } : {}) });
        await settle();
      } },
    });
    expect(await composition.docker?.available()).toBe(true);
    const origin = "https://console.example.test";
    registerRequestGuards(app, {
      config: { ...config, publicBaseUrl: origin }, isReaderPost: isReviewViewQuestionReaderPost,
      userAuth: { enabled: true, async authenticate(request) {
        return request.headers.viewer ? { ...user, id: Number(request.headers.viewer) } : undefined;
      } },
    });
    composition.register?.(app, async () => signer.publicKey);
    const tasks: string[] = [];
    const available = registerReviewViewQuestionRoutes(app, {
      views: store, gitlab, questions: composition.questions, native: composition.native, docker: composition.docker,
      expiresAt: () => new Date(Date.now() + 60_000), tasks: { enqueue: async id => { tasks.push(id); } },
    });
    app.get("/api/review-views/" + view.id, async request => ({ enabled: await available(request, view.id) }));
    const url = "/api/review-views/" + view.id + "/questions";
    const list = async (viewer: string) => (await app.inject({ method: "GET", url, headers: { viewer } })).json().questions;
    const payload = { requestId: randomUUID(), fileId: "f", fileIds: ["f"], hunks: [{ fileId: "f", hunkId: "h" }], anchor: { hunkId: "h", side: "new", line: 1 },
      question: "Only my question", startSha, baseSha, headSha, viewTaskId: producer.id };
    const submit = () => app.inject({ method: "POST", url, headers: { viewer: "31", origin }, payload });
    const get = await app.inject({ method: "GET", url: "/api/review-views/" + view.id, headers: { viewer: "31" } });
    expect(get.json()).toEqual({ enabled: mode === "disabled" ? "read" : true });
    if (mode === "disabled") {
      expect(composition.register).toBeUndefined();
      const blocked = await submit();
      expect(blocked.statusCode).toBe(422);
      expect(blocked.json().error).toBe("review_view_question_rejected");
      expect(tasks).toEqual([]);
      expect(await db.task.count()).toBe(1);
      expect(fetch).not.toHaveBeenCalled();
      return;
    }
    if (!composition.register || !composition.worker?.dispatchSubstrate) throw new Error("Missing private executor");
    const executePrompt = vi.fn();
    const worker = await createEnforceWorker(store, config, { executePrompt } as never, undefined, { privateQuestions: composition.worker });
    if (mode === "docker-language" || mode === "substrate-language") {
      const engine = vi.spyOn(dockerEvidence, "localPrivateDockerEngineId").mockResolvedValue("synthetic-docker-engine");
      const launch = vi.spyOn(dockerEvidence, "runDockerPrivateEvidence").mockImplementation(privateQuestionRunner);
      try {
        const ask = async (language: "en" | "zh-CN" | "none", replyToQuestionId?: string) => {
          const response = await app.inject({ method: "POST", url, headers: { viewer: "31", origin },
            payload: { ...(replyToQuestionId ? { headSha, baseSha, startSha, viewTaskId: producer.id, question: "Explain more" } : payload),
              requestId: randomUUID(), replyToQuestionId, visibility: language === "en" ? "review" : "private" } });
          expect(response.statusCode).toBe(202);
          const taskId = tasks.at(-1)!;
          if (tasks.length === 1) {
            // A due capacity retry is still waiting until this worker claims it.
            await store.updateTask(taskId, projectCapacityDelay(taskId, (await store.getTask(taskId))!.payload,
              { limit: 1, attempts: 1, excludedTriggers: [], retryAt: new Date(0).toISOString() }));
            const [queued] = await list("31");
            expect(queued).toMatchObject({ status: "PENDING", waitingReason: "project_capacity" });
            for (const key of ["taskId", "processAfter", "payload", "capacityWait"]) expect(queued).not.toHaveProperty(key);
            expect((await list("32"))[0]).not.toHaveProperty("waitingReason");
          }
          await worker.processTask(taskId);
          expect((await store.getTask(taskId))?.status).toBe("COMPLETED");
          expect(fetch.mock.calls.length).toBe(tasks.length + 1);
          // Inspect precisely what the model received. Never include the
          // prompt, headers, or the private turn in a failure report.
          const body = JSON.parse(String(fetch.mock.calls.at(-1)![1]?.body));
          const prompt = String(body.input);
          expect(prompt.includes("other.ts")).toBe(true);
          expect(prompt.includes("2: export const symbol = route.query.name;")).toBe(tasks.length === 1);
          if (tasks.length === 1) {
            expect(prompt.includes("selected(item);")).toBe(true);
            expect(prompt.includes("3: +unrelated();")).toBe(true);
            expect(prompt.includes("4: +function selected(item) { return { query: { name: item.name }")).toBe(true);
            expect(prompt.includes("Distinguish a caller passing data")).toBe(true);
            expect(prompt.includes('"matches":[{"path":"unchanged.ts"')).toBe(true);
            expect(prompt.includes("omitted before") || prompt.includes("omitted after")).toBe(false);
          }
          expect(discussionVersion).toBe(tasks.length);
          expect(prompt.includes("Discussion revision " + tasks.length)).toBe(true);
          expect(prompt.includes('"fileReferences"')).toBe(!replyToQuestionId);
          expect(prompt.includes('"oldStart":1') && prompt.includes('"newLines":1')).toBe(!replyToQuestionId);
          expect(prompt.includes("smallest directly supporting lines")).toBe(true);
          expect(prompt.includes('"selection"')).toBe(!replyToQuestionId);
          const count = (pattern: RegExp) => prompt.match(pattern)?.length ?? 0;
          expect({
            contracts: count(/Final output language contract:/g), english: count(/human-facing JSON text in English/g),
            chinese: count(/使用简体中文/g), project: count(/^## Project instructions$/gm),
            pilot: count(/pilot-guidance/g), history: count(/Earlier private turns/g),
            environment: count(/browser|visualVerification|selenium|playwright|project-run/gi), tools: body.tools?.length ?? 0,
          }).toEqual({ contracts: Number(language !== "none"), english: Number(language === "en"),
            chinese: Number(language === "zh-CN"), project: Number(language === "en"), pilot: Number(language === "en"),
            history: Number(Boolean(replyToQuestionId)), environment: 0, tools: 0 });
          return response.json().id as string;
        };
        await store.updateSystemSettings({ promptLanguage: "zh-CN" });
        await store.updateGroupSettings("sample", { promptLanguage: "en" });
        await store.updateProjectSettings(project.id, { projectPrompt: "pilot-guidance" });
        const initial = await ask("en");
        if (mode === "docker-language") {
          // An existing conversation predates per-binding attribution.
          await db.$executeRawUnsafe(`UPDATE "Task" SET "payloadJson" = "payloadJson"
            #- '{providerResolved,credentialBindingId}' #- '{providerResolved,credentialOwnerGitlabUserId}'
            WHERE id = $1`, tasks[0]);
        }
        await store.updateProjectSettings(project.id, { promptLanguage: "none", projectPrompt: null });
        const next = await ask("en", initial);
        const neutral = await ask("none");
        await store.updateGroupSettings("sample", { promptLanguage: null });
        await store.updateProjectSettings(project.id, { promptLanguage: null });
        const latest = await ask("en", next);
        await ask("none", neutral);
        await ask("zh-CN");
        const shared = () => list("32");
        const change = (viewer: string, id: string, visibility: "private" | "review") => app.inject({
          method: "POST", url: url + "/" + id + "/visibility", headers: { viewer, origin }, payload: { visibility },
        });
        const rows = await shared();
        expect(rows).toHaveLength(3);
        expect(rows.map((row: { id: string }) => row.id).sort()).toEqual([initial, next, latest].sort());
        for (const row of rows) {
          expect(row).toMatchObject({ visibility: "review", conversationId: initial, readOnly: true, status: "COMPLETED" });
          for (const key of ["canFollowUp", "canSteer", "gitlabUserId", "images", "taskId", "activitySnapshot"]) expect(row).not.toHaveProperty(key);
          if (row.id !== initial) {
            expect(row.scope).toBe("review");
            expect(row).not.toHaveProperty("fileIds");
            expect(row).not.toHaveProperty("hunks");
          }
        }
        expect((await change("32", next, "private")).statusCode).toBe(409);
        expect((await app.inject({ method: "POST", url, headers: { viewer: "32", origin },
          payload: { ...payload, requestId: randomUUID(), replyToQuestionId: initial } })).statusCode).toBe(422);
        expect((await change("31", next, "private")).statusCode).toBe(200);
        expect(await shared()).toEqual([]);
        expect((await change("31", initial, "review")).statusCode).toBe(200);
        expect(await shared()).toHaveLength(3);
        expect(launch.mock.calls.length).toBe(docker ? tasks.length : 0);
      } finally {
        launch.mockRestore();
        engine.mockRestore();
      }
      return;
    }
    if (docker) {
      const engine = vi.spyOn(dockerEvidence, "localPrivateDockerEngineId").mockResolvedValue("synthetic-docker-engine");
      const launch = vi.spyOn(dockerEvidence, "runDockerPrivateEvidence");
      if (method === "oauth") launch.mockImplementationOnce(privateQuestionRunner);
      launch.mockRejectedValue(new Error("Unexpected inference"));
      try {
        const headers = { viewer: "31", origin };
        const ask = async (replyToQuestionId?: string) => {
          const response = await app.inject({ method: "POST", url, headers,
            payload: { ...payload, requestId: randomUUID(), replyToQuestionId } });
          expect(response.statusCode).toBe(202);
          return { taskId: tasks.at(-1)!, id: response.json().id as string };
        };
        if (method === "oauth") {
          const { taskId } = await ask();
          await worker.processTask(taskId);
          const task = await store.getTask(taskId);
          expect(task?.status).toBe("COMPLETED");
          expect(task?.payload).toMatchObject({ providerResolved: { gateway: "codex-native-oauth",
            credentialId: credential.id, credentialBindingId: binding.id, credentialOwnerGitlabUserId: 51 } });
          expect(launch).toHaveBeenCalledOnce();
          expect(launch.mock.calls[0]![0].stateless).toBeDefined();
          expect(launch.mock.calls[0]![0].nativeOAuth).toBeUndefined();
          expect(fetch).toHaveBeenCalledOnce();
          const [target, init] = fetch.mock.calls[0]!;
          expect(String(target)).toBe("https://chatgpt.com/backend-api/codex/responses");
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-owner");
          fetch.mockClear();
          launch.mockClear();
        }
        const first = await ask();
        const stop = await ask();
        expect((await app.inject({ method: "POST", url: url + "/" + stop.id + "/cancel", headers, payload: {} })).statusCode).toBe(200);
        const follow = await ask(stop.id);
        const stale = await ask();
        expect(await store.deleteCredentialBinding(binding.id)).toBe(true);
        await worker.processTask(stop.taskId);
        expect((await store.getTask(stop.taskId))?.status).toBe("CANCELLED");
        for (const { taskId, id } of [first, follow]) {
          await worker.processTask(taskId);
          const pending = await store.getTask(taskId);
          expect(pending?.status).toBe("PENDING");
          expect(Date.parse(pending!.processAfter!)).toBeGreaterThan(Date.now());
          const retry = (await list("31")).find((row: { id: string }) => row.id === id);
          expect(retry.status).toBe("PENDING");
          expect(retry).not.toHaveProperty("waitingReason");
          await worker.processTask(taskId);
          expect((await store.getTask(taskId))?.processAfter).toBe(pending!.processAfter);
          await db.task.update({ where: { id: taskId }, data: { processAfter: new Date(0) } });
          await worker.processTask(taskId);
          expect((await store.getTask(taskId))?.status).toBe("FAILED");
          expect((await store.listRecoverableProcessTasks(new Date().toISOString())).some(t => t.id === taskId)).toBe(false);
        }
        const rows = await list("31");
        for (const { id } of [first, follow]) {
          expect(rows).toContainEqual(expect.objectContaining({ id, status: "FAILED", admissionFailed: true, answer: null,
            fileId: "f", fileIds: ["f"] }));
        }
        expect(JSON.stringify(rows)).not.toContain(credential.id);
        expect(await list("32")).toEqual([]);
        await store.upsertMergeRequestLifecycle({ ...mr, headSha: "d".repeat(40), status: "OPEN", containerId: "", workspacePath: "" });
        await worker.processTask(stale.taskId);
        expect((await store.getTask(stale.taskId))?.status).toBe("FAILED");
        expect(launch).not.toHaveBeenCalled();
        expect(executePrompt).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(observed).toEqual([]);
        return;
      } finally {
        launch.mockRestore();
        engine.mockRestore();
      }
    }
    if (browser) {
      await browser.run(app, view.id, { headSha, baseSha, startSha, viewTaskId: producer.id }, async () => {
        expect(tasks).toHaveLength(1);
        await worker.processTask(tasks[0]!);
      });
      expect(tasks).toHaveLength(1);
      expect(observed.at(-1)).toBe(204);
    } else {
      expect((await submit()).statusCode).toBe(202);
      expect((await submit()).statusCode).toBe(202);
      expect(tasks[0]).toBeTruthy();
      expect(tasks).toEqual([tasks[0], tasks[0]]);
      for (const taskId of tasks) await worker.processTask(taskId);
      if (rejection) {
        expect(observed).toEqual([200, 403, 204]);
        expect(fetch).toHaveBeenCalledOnce();
        const list = await app.inject({ method: "GET", url, headers: { viewer: "31" } });
        expect(list.json().questions).toMatchObject([{ status: "FAILED", answer: null, failureReason: rejection.reason,
          question: payload.question, fileId: payload.fileId, position: { headSha } }]);
        // The shared project credential belongs to the maintainer, not this question's author.
        expect(list.json().questions[0]).not.toHaveProperty("loginLabel");
        expect(list.body).not.toContain("synthetic-private-detail");
        return;
      }
      expect(observed).toEqual(mode === "revoked" ? [200, 403] : mode === "steer"
        ? [200, 200, 409, 200, 200, 204, 200, 403, 409, 204] : [200, 200, 409, 204]);
    }
    expect(executePrompt).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(mode === "revoked" ? 0 : mode === "steer" || browser ? 2 : 1);
    if (mode === "steer" || browser) expect(String(fetch.mock.calls[1]![1]?.body)).toContain("Focus on ordering");
    expect((await store.getTask(tasks[0]!))?.status).toBe(mode === "revoked" ? "FAILED" : "COMPLETED");
    if (mode !== "revoked") {
      const [, init] = fetch.mock.calls[0]!;
      expect(new Headers(init?.headers).get("authorization")).toBe(method === "oauth" ? "Bearer synthetic-owner" : "Bearer synthetic-key");
      expect(String(init?.body)).toContain("selected");
      if (!browser) expect(String(init?.body)).toContain("+selected");
      expect(String(init?.body)).toContain("unrelated");
      expect(await list("31")).toMatchObject([{ answer: "viewer-only answer", status: "COMPLETED", fileId: "f",
        ...(!browser && { fileIds: ["f"], hunks: [{ fileId: "f", hunkId: "h" }] }) }]);
      expect(await list("32")).toEqual([]);
    }
    expect(await db.tokenUsageEvent.count({ where: { taskId: tasks[0]! } })).toBe(0);
    expect(JSON.stringify(await store.getLogs(tasks[0]!))).not.toMatch(/selected|synthetic|Only my question|viewer-only answer|Focus on ordering/);
  } finally {
    inspect.mockRestore();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
