import { describe, expect, it } from "vitest";

import { InMemoryStore } from "../apps/server/src/store.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { createTaskLaunchGate, deniedLaunchBody, type LaunchIntent } from "../apps/server/src/task-launch-request.ts";
import { enforceGitLabStub } from "./helpers/enforce-fixture.ts";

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
});
