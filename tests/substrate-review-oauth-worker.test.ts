import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { GitLabMergeRequestDetails } from "../packages/gitlab/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { registerSubstrateCodexGateway, SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../apps/server/src/http/gateway-proxy.ts";
import { providerResolvedFromTask } from "../apps/server/src/provider-config.ts";
import { GitLabReporter, type GitLabNoteClient } from "../apps/server/src/reporter.ts";
import type { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { type SubstrateReviewInput, type SubstrateReviewResult } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { Worker } from "../apps/server/src/worker.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";

it("streams a frozen OAuth review through the Worker and writes one GitLab discussion", async () => {
  const store = new InMemoryStore();
  const actorGateway = Fastify();
  const simulatedUpstream = Fastify();
  const authDir = await mkdtemp(path.join(tmpdir(), "substrate-oauth-fixture-"));
  const project = { id: 41, pathWithNamespace: "example/review" };
  const head = "a".repeat(40), base = "b".repeat(40);
  const model = "fixture-model", actorToken = "synthetic.actor.jwt", bearer = "synthetic-upstream-oauth";
  const review = { changeSummary: "Updated the fixture", comments: [{ body: "Check boundary behavior", path: "src/index.ts", line: 7 }] };
  try {
    await writeFile(path.join(authDir, "models.json"), JSON.stringify({ codex: { model, effort: "medium" } }));
    const config = loadConfig({ GITLAB_URL: "https://git.example.invalid", PUBLIC_BASE_URL: "https://review.example.invalid", PROVIDER_AUTH_DIR: authDir });
    const reserved = await store.reserveMergeRequestReviewTask({
      trigger: "MR_ASSIGNED_REVIEW", project, agent: "codex", headSha: head,
      mergeRequest: { iid: 7, sourceBranch: "feature", targetBranch: "main" }, payload: {},
    });
    const taskId = reserved.task!.id;
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "group-fixture",
      ownerGitlabUserId: 1, ownerUsername: "fixture" });
    const binding = await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
      targetKind: "group", targetRef: "example", boundByUserId: 1 });
    const attribution = { credentialId: credential.id, label: credential.label, ownerUsername: "fixture", source: "group" as const };
    const resolution = { ...attribution, ok: true as const, method: "oauth" as const, bindingId: binding.id, ownerGitlabUserId: 1, exclusions: [] };
    const gitlab = {
      getProject: vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace })),
      getMergeRequest: vi.fn(async () => ({ state: "opened", iid: 7, project_id: project.id, source_project_id: project.id,
        target_branch: "main", sha: head, diff_refs: { head_sha: head, start_sha: base, base_sha: base } } as GitLabMergeRequestDetails)),
      createMergeRequestNote: vi.fn<GitLabNoteClient["createMergeRequestNote"]>(async () => undefined),
      createIssueNote: vi.fn<GitLabNoteClient["createIssueNote"]>(async () => undefined),
      createMergeRequestDiscussion: vi.fn<NonNullable<GitLabNoteClient["createMergeRequestDiscussion"]>>(async () => undefined),
    };
    const upstreamCalls: unknown[] = [];
    simulatedUpstream.post("/backend-api/codex/responses", (request, reply) => {
      upstreamCalls.push({ authorization: request.headers.authorization, body: request.body });
      if (request.headers.authorization !== `Bearer ${bearer}`) return reply.code(401).send();
      return reply.type("text/event-stream").send(`data: ${JSON.stringify(review)}\n\n`);
    });
    const upstreamOrigin = await simulatedUpstream.listen({ host: "127.0.0.1", port: 0 });
    const active = async () => (await store.getTask(taskId))?.status === "RUNNING";
    await registerSubstrateCodexGateway(actorGateway, {
      authorize: async token => token === actorToken && await active()
        ? { model, authorization: { bearer }, isActive: active } : undefined,
      modelUpstream: { fetch: (url, options) => {
        expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");
        return fetch(`${upstreamOrigin}/backend-api/codex/responses`, options);
      } },
    });
    let staged: SubstrateReviewInput | undefined, result: SubstrateReviewResult | undefined;
    const actorPosts = vi.fn(async () => {
      const task = await store.getTask(taskId);
      expect(task && providerResolvedFromTask(task)).toMatchObject({
        gateway: "codex-native-oauth", source: "group", credentialId: credential.id, model, modelEffort: "medium",
      });
      const response = await actorGateway.inject({ method: "POST", url: `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`,
        headers: { authorization: `Bearer ${actorToken}` }, payload: { model, input: staged?.prompt, stream: true } });
      expect(response.statusCode).toBe(200);
      result = { targetSha: head, status: "completed", review: JSON.parse(response.body.slice("data: ".length)) };
      return {} as Awaited<ReturnType<SubstrateActorService["start"]>>;
    });
    const dispatcher = new SubstrateReviewDispatcher({
      modelProvider: "codex-native-oauth", project, gitlabOrigin: config.gitlabUrl, gitlab,
      actors: { start: actorPosts }, runs: { get: async () => undefined },
      receipts: {
        stageInput: async (_taskId, _runOwner, _runId, input) => { staged = input; return true; },
        stagedInput: async () => staged, result: async () => result,
      },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "fixture" }, templateVersion: "v1", rules: [] }),
    });
    const executePrompt = vi.fn();
    const worker = new Worker(store, config, { executePrompt } as unknown as AgentRunner, new GitLabReporter(gitlab, config.publicBaseUrl), {
      substrateReview: dispatcher, credentialScopeGate: async () => ({ kind: "allowed", halt: false, resolution, attribution }),
    });
    await worker.processTask(taskId);
    const completed = await store.getTask(taskId);
    expect(completed).toMatchObject({ status: "COMPLETED", reportStatus: "REPORTED" });
    expect(actorPosts).toHaveBeenCalledOnce();
    expect(executePrompt).not.toHaveBeenCalled();
    expect(upstreamCalls).toEqual([{ authorization: `Bearer ${bearer}`,
      body: { model, input: staged?.prompt, stream: true, store: false } }]);
    await worker.processTask(taskId);
    expect(gitlab.createMergeRequestDiscussion).toHaveBeenCalledOnce();
    expect(gitlab.createMergeRequestDiscussion).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id, mergeRequestIid: 7, body: expect.stringContaining("Check boundary behavior"),
    }));
    const after = await actorGateway.inject({ method: "POST", url: `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`,
      headers: { authorization: `Bearer ${actorToken}` }, payload: { model } });
    expect(after.statusCode).toBe(401);
  } finally {
    await actorGateway.close();
    await simulatedUpstream.close();
    await rm(authDir, { recursive: true, force: true });
  }
});
