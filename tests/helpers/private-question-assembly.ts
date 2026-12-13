import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import type { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { createEnforceWorker } from "./enforce-worker.ts";

type Composition = Parameters<typeof composePrivateReviewQuestions>[0];

export async function exercisePrivateQuestion(db: Composition["db"], store: PrismaTaskStore, runs: PrismaActorRunStore,
  mode: "oauth" | "apikey" | "revoked" | "disabled") {
  const method = mode === "oauth" ? "oauth" : "apikey";
  const project = { id: 7, pathWithNamespace: "sample/review" };
  const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const mr = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha };
  await store.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
  const producer = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest,
    generation: 1, headSha, payload: { runnerSubstrateReview: true } });
  await store.updateTask(producer.id, { status: "COMPLETED" });
  const { view } = await store.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id, diff: {
    headSha, baseSha, startSha, truncated: false, files: [{
      fileId: "f", oldPath: "a.ts", newPath: "a.ts", change: "modified", binary: false, generated: false,
      additions: 1, deletions: 1, truncated: false, oldLineCount: 1, newLineCount: 1, hunks: [{
        hunkId: "h", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: "",
        lines: [{ kind: "del", oldLine: 1, text: "old" }, { kind: "add", newLine: 1, text: "selected" }],
      }],
    }],
  } });
  const user = { id: 31, username: "owner", scopes: ["read_api"], accessToken: "synthetic-login",
    accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const version = { id: 9, merge_request_id: 306, state: "collected", head_commit_sha: headSha,
    base_commit_sha: baseSha, start_commit_sha: startSha, diffs: [
      { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-old\n+selected" },
      { old_path: "other.ts", new_path: "other.ts", diff: "@@ -1 +1 @@\n-old\n+unrelated" },
    ] };
  let access = 20;
  const gitlab: Composition["gitlab"] = {
    asUser: () => ({
      getProject: async () => ({ id: 7, path_with_namespace: project.pathWithNamespace }),
      getMergeRequest: async () => ({ id: 306, iid: 3, project_id: 7, source_project_id: 7, state: "opened",
        sha: headSha, source_branch: "feature", target_branch: "main",
        diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: headSha } }),
      listMergeRequestDiffVersions: async () => [version], getMergeRequestDiffVersion: async () => version,
    }) as unknown as ReturnType<Composition["gitlab"]["asUser"]>,
    projectAccess: async () => access,
  };
  const credential = await store.createCredential({ agent: "codex", method, label: "owner",
    ownerGitlabUserId: user.id, ownerUsername: user.username });
  await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
    targetKind: "project", targetRef: "7", boundByUserId: user.id });
  await store.upsertRunPreference({ scopeKind: "project", scopeRef: "7" }, { perAgent: { codex: { model: "project-model" } } });
  const root = await mkdtemp(path.join(tmpdir(), "ask-private-"));
  const app = Fastify();
  const inspect = vi.spyOn(dockerEvidence, "inspectPrivateDockerQuestionImage").mockResolvedValue("sha256:" + "d".repeat(64));
  try {
    const config = { ...loadConfig({ RUNNER_IMAGE: "runner:fixture" }), workspaceRoot: root, credentialsRoot: root, runnerBackend: "docker" as const };
    await mkdir(path.join(root, credential.id), { mode: 0o700 });
    await writeFile(path.join(root, credential.id, "auth.json"), JSON.stringify(method === "apikey"
      ? { OPENAI_API_KEY: "synthetic-key" }
      : { last_refresh: new Date().toISOString(), tokens: { access_token: "synthetic-owner", refresh_token: "synthetic-renew" } }),
    { mode: 0o600 });
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("synthetic-wire", {
      headers: { "content-type": method === "oauth" ? "text/event-stream" : "application/json" },
    }));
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
        const actor = { atespace: "private", name: "only", uid: randomUUID() };
        await runs.reserve({ actor, runId, taskId, targetSha, planHash: "fixture", templateVersion: "fixture",
          actorTemplate: { atespace: actor.atespace, name: "test" } });
        await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
        const now = Math.floor(Date.now() / 1000);
        const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
        const message = encode({ alg: "ES256", typ: "JWT" }) + "." + encode({
          iss: issuer, aud: [PRIVATE_QUESTION_AUDIENCE], iat: now, nbf: now - 5, exp: now + 300,
          sub: "actor/private/only", "actor.ate.dev": { atespace: actor.atespace, actorName: actor.name, actorUID: actor.uid },
        });
        const token = message + "." + sign("sha256", Buffer.from(message), {
          key: signer.privateKey, dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
        const keys = generateKeyPairSync("ed25519");
        const url = "/internal/substrate/private-question";
        const boot = await app.inject({ method: "POST", url: url + "/input", headers,
          payload: { publicKey: keys.publicKey.export({ format: "jwk" }).x! } });
        observed.push(boot.statusCode);
        const { model, prompt, inputSha256 } = boot.json();
        if (mode === "revoked") access = 10;
        async function send(kind: "responses" | "result", data: unknown) {
          const payload = JSON.stringify(data);
          const bytes = Buffer.concat([
            Buffer.from(`ci-agent.substrate.private-question.${kind}.v1\n${runId}\n${actor.uid}\n`),
            createHash("sha256").update(payload).digest(),
          ]);
          const signature = sign(null, bytes, keys.privateKey).toString("base64url");
          const response = await app.inject({ method: kind === "responses" ? "POST" : "PUT", payload,
            url: url + "/" + runId + "/" + kind, headers: { ...headers, "x-ci-agent-signature": signature } });
          observed.push(response.statusCode);
        }
        const body = { model, input: prompt, store: false };
        await send("responses", body);
        if (mode === "revoked") return;
        await send("responses", body);
        await send("result", { status: "completed", answer: "viewer-only answer", inputSha256 });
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
    const payload = { requestId: randomUUID(), fileId: "f", anchor: { hunkId: "h", side: "new", line: 1 },
      question: "Only my question", startSha, baseSha, headSha, viewTaskId: producer.id };
    const submit = () => app.inject({ method: "POST", url, headers: { viewer: "31", origin }, payload });
    const get = await app.inject({ method: "GET", url: "/api/review-views/" + view.id, headers: { viewer: "31" } });
    expect(get.json()).toEqual({ enabled: mode !== "disabled" });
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
    expect((await submit()).statusCode).toBe(202);
    expect((await submit()).statusCode).toBe(202);
    expect(tasks[0]).toBeTruthy();
    expect(tasks).toEqual([tasks[0], tasks[0]]);
    const executePrompt = vi.fn();
    const worker = await createEnforceWorker(store, config, { executePrompt } as never, undefined, { privateQuestions: composition.worker });
    for (const taskId of tasks) await worker.processTask(taskId);
    expect(observed).toEqual(mode === "revoked" ? [200, 403] : [200, 200, 409, 204]);
    expect(executePrompt).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(mode === "revoked" ? 0 : 1);
    expect((await store.getTask(tasks[0]!))?.status).toBe(mode === "revoked" ? "FAILED" : "COMPLETED");
    if (mode !== "revoked") {
      const [, init] = fetch.mock.calls[0]!;
      expect(new Headers(init?.headers).get("authorization")).toBe(method === "oauth" ? "Bearer synthetic-owner" : "Bearer synthetic-key");
      expect(String(init?.body)).toContain("selected");
      expect(String(init?.body)).not.toContain("unrelated");
      const list = async (viewer: string) => (await app.inject({ method: "GET", url, headers: { viewer } })).json().questions;
      expect(await list("31")).toMatchObject([{ answer: "viewer-only answer", status: "COMPLETED" }]);
      expect(await list("32")).toEqual([]);
    }
    expect(await db.tokenUsageEvent.count({ where: { taskId: tasks[0]! } })).toBe(0);
    expect(JSON.stringify(await store.getLogs(tasks[0]!))).not.toMatch(/selected|synthetic|Only my question|viewer-only answer/);
  } finally {
    inspect.mockRestore();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}
