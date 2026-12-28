import { describe, expect, it, vi } from "vitest";
import type { AgentRunner } from "../packages/runner/src/index.ts";

import { InMemoryStore } from "../apps/server/src/store.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { createAddonRunnerSupport } from "../apps/server/src/launch-runner-support.ts";
import type { CodingAgentAddon } from "../apps/server/src/coding-agent-addons.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { createTaskLaunchGate, deniedLaunchBody, type LaunchIntent } from "../apps/server/src/task-launch-request.ts";
import { enforceGitLabStub } from "./helpers/enforce-fixture.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

const project = { id: 7, pathWithNamespace: "group/app" };
const mergeRequest = { iid: 3, title: "t", sourceBranch: "f", targetBranch: "main" };
describe("the launch gate with runner support (phase 2 2.0 E2a)", () => {
  const intent: LaunchIntent = { project, mergeRequest, agent: "codex", trigger: "CI_REBASE", explicit: {} };

  it("refuses before the credential check, creating no task, and says why", async () => {
    const store = new InMemoryStore();
    const gate = createTaskLaunchGate({
      config: {}, store, gitlab: enforceGitLabStub(), cache: createCredentialResolverCache(), memoTtlMs: 0,
      runnerSupport: async () => ({ status: "rejected", reason: "运行环境暂不支持 `/ci-rebase`。" }),
    });
    const result = await gate.preflight(intent);
    expect(result).toEqual({ admit: false, noteText: "运行环境暂不支持 `/ci-rebase`。", runnerUnsupported: true });
    expect(await store.listTasks()).toEqual([]);
    expect(result.admit === false && deniedLaunchBody(result)).toEqual({
      status: "blocked", reason: "runner_environment_unsupported", message: "运行环境暂不支持 `/ci-rebase`。",
    });
  });

  it("checks every operation against the preferred addon, including on a credential memo hit", async () => {
    const store = new InMemoryStore();
    const agent = "addon-ink";
    const addon: CodingAgentAddon = { id: agent, image: "example.org/ink@sha256:" + "a".repeat(64),
      displayName: "Ink", login: ["apikey"], operations: ["review"] };
    const config = { codingAgentAddons: [addon] };
    const credential = await store.createCredential({ agent, method: "apikey", label: "Ink", ownerGitlabUserId: 7, ownerUsername: "alice" });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent, targetKind: "system", boundByUserId: 7 });
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, { defaultAgent: agent });
    const lookup = vi.spyOn(store, "listCredentialBindingsForTargets");
    const gate = createTaskLaunchGate({ config, store, gitlab: enforceGitLabStub(), cache: createCredentialResolverCache(),
      runnerSupport: createAddonRunnerSupport(config) });
    expect(await gate.preflight({ ...intent, trigger: "SLASH_REVIEW" })).toMatchObject({
      admit: true, payload: { providerPreResolved: { agent, credentialId: credential.id } },
    });
    for (const trigger of ["MR_FIX_PLAN", "MR_REVIEW_FOLLOWUP", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "SESSION_OPEN"] as const) {
      expect(await gate.preflight({ ...intent, trigger })).toMatchObject({
        admit: false, runnerUnsupported: true, noteText: expect.stringContaining(agent),
      });
    }
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await store.listTasks()).toEqual([]);
    const explicit = { ...intent, agent: "addon-removed" as const, explicit: { agent: "addon-removed" as const } };
    expect(await gate.preflight(explicit)).toMatchObject({ admit: false, runnerUnsupported: true, noteText: expect.stringContaining("扩展不可用") });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("applies the same rule to module admission and leaves agentless work alone", async () => {
    const store = new InMemoryStore();
    const agent = "addon-ink";
    const runnerSupport = createAddonRunnerSupport({ codingAgentAddons: [{ id: agent, image: "example.org/ink@sha256:" + "a".repeat(64),
      displayName: "Ink", login: ["apikey"], operations: ["session"] }] });
    const port = taskEnqueuePort({ store, runnerSupport });
    const request = { agent, project, trigger: "MR_REVIEW_VIEW" as const, mergeRequest, dedupeKey: "view", payload: {} } as const;
    const refused = await port.runnerRefusal(request);
    expect(refused).toContain("评审");
    expect(await port.create(request)).toEqual({ created: false, refused });
    expect(await store.listTasks()).toEqual([]);
    expect(await port.runnerRefusal({ ...request, trigger: "MR_REVIEW_VIEW_HOVER" })).toBeUndefined();
  });

  it.each(["docker", "substrate"])("rechecks a queued review on %s after an operation is withdrawn", async backend => {
    const store = new InMemoryStore();
    const agent = "addon-ink";
    const credential = await store.createCredential({ agent, method: "apikey", label: "Ink", ownerGitlabUserId: 7, ownerUsername: "alice" });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent, targetKind: "system", boundByUserId: 7 });
    const { task } = await store.reserveMergeRequestReviewTask({ project, mergeRequest, agent, trigger: "SLASH_REVIEW",
      headSha: "a".repeat(40), command: { kind: "review", scope: "diff" }, payload: { providerRequest: { agent } } });
    const config = loadConfig({ CODING_AGENT_ADDONS: JSON.stringify([{ id: agent, displayName: "Ink", login: ["apikey"],
      image: "example.org/ink@sha256:" + "a".repeat(64), substrateAnthropicImage: "example.org/review@sha256:" + "b".repeat(64),
      operations: ["session"] }]) });
    const executePrompt = vi.fn();
    const dispatch = vi.fn();
    const worker = await createEnforceWorker(store, config, { executePrompt } as unknown as AgentRunner, undefined,
      backend === "substrate" ? { substrateReview: { supports: () => true, requiresInitialReview: () => true, dispatch } } : {});
    await worker.processTask(task!.id);
    expect(await store.getTask(task!.id)).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("未启用评审") });
    expect(executePrompt).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
