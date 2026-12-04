import { readFile } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import {
  createCredentialAttributionResolver,
  createCredentialScopeGateRunner,
  hasMethod,
  type CredentialGateDependencies,
} from "../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import type { CredentialBindingWithCredential } from "../apps/server/src/store.ts";
import type { Task } from "../packages/shared/src/index.ts";

function createTask(): Task {
  return {
    id: "task_1",
    trigger: "MR_UPDATED_REVIEW",
    status: "PENDING",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    agent: "codex",
    dedupeKey: "dedupe",
    payload: {},
    createdAt: new Date().toISOString(),
    triggerActor: { gitlabUserId: 7, username: "alice" },
  };
}

function systemBinding(): CredentialBindingWithCredential {
  const { targetRef: _projectRef, ...rest } = projectBinding();
  return { ...rest, id: "bind_sys", targetKind: "system" };
}

function projectBinding(): CredentialBindingWithCredential {
  return {
    id: "bind_1",
    credentialId: "cred_1",
    targetKind: "project",
    targetRef: "123",
    boundByUserId: 1,
    boundAt: new Date().toISOString(),
    credential: {
      id: "cred_1",
      agent: "codex",
      method: "oauth",
      label: "team-label",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
    },
  } as unknown as CredentialBindingWithCredential;
}

function createDeps(bindings: CredentialBindingWithCredential[] = []) {
  const listCredentialBindingsForTargets = vi.fn(async () => bindings);
  const gitlab = {
    getUser: vi.fn(async () => ({ id: 42, username: "carol", state: "active" })),
    getProjectMemberAll: vi.fn(async () => ({ access_level: 40 })),
    getGroupMemberAll: vi.fn(async () => undefined),
  };
  const deps: CredentialGateDependencies = {
    store: { listCredentialBindingsForTargets },
    gitlab,
    cache: createCredentialResolverCache(),
    config: { publicBaseUrl: "https://ci.example.com" },
  };
  return { deps, listCredentialBindingsForTargets, gitlab };
}

describe("credential scope wiring", () => {
  {
    it("only looks at the system layer for an actorless task", async () => {
      // auto-fix-decider and OAuth-less deployments have no trigger actor;
      // actorlessOf decides that on gitlabUserId alone (v3 §5.1), so this is the
      // only thing standing between those tasks and a project-layer credential
      // nobody authorised them to use.
      const { deps, listCredentialBindingsForTargets } = createDeps([systemBinding()]);
      const task = { ...createTask(), triggerActor: undefined };

      const outcome = await createCredentialScopeGateRunner(deps)({ task, retryCount: 0 });

      expect(outcome.kind).toBe("allowed");
      expect(listCredentialBindingsForTargets).toHaveBeenCalledWith([{ targetKind: "system" }]);
    });

    it("denies an actorless task with only a project binding", async () => {
      const { deps } = createDeps([projectBinding()]);
      const task = { ...createTask(), triggerActor: undefined };

      const outcome = await createCredentialScopeGateRunner(deps)({ task, retryCount: 0 });

      expect(outcome.kind).toBe("blocked");
    });

    it("really resolves", async () => {
      // Guards against a factory that is simply broken.
      const { deps, listCredentialBindingsForTargets } = createDeps([projectBinding()]);

      const outcome = await createCredentialScopeGateRunner(deps)({ task: createTask(), retryCount: 0 });

      expect(outcome.kind).toBe("allowed");
      expect(listCredentialBindingsForTargets).toHaveBeenCalledTimes(1);

      const attribution = await createCredentialAttributionResolver(deps)(createTask());
      expect(attribution).toMatchObject({ credentialId: "cred_1", ownerUsername: "carol", source: "project" });
      expect(attribution && hasMethod(attribution)).toBe(true);
    });

    it("denies when nothing is bound", async () => {
      const { deps } = createDeps([]);

      const outcome = await createCredentialScopeGateRunner(deps)({ task: createTask(), retryCount: 0 });

      expect(outcome.kind).toBe("blocked");
      expect(await createCredentialAttributionResolver(deps)(createTask())).toBeUndefined();
    });
  }
});

/**
 * #82 P2-6: all launch paths must share one resolver cache instance. That is
 * asserted on the syntax tree in tests/startup.test.ts ("credential resolver
 * cache"): one `createCredentialResolverCache()` call, and every `cache` /
 * `credentialCache` hand-over in index.ts is that const. What is left here
 * reads the source because importing index.ts has real side effects (it
 * constructs a queue and a server).
 */
// Text guard, docs/development/testing.md "只能读文本的守护", group 3.
describe("index.ts credential dependency wiring", () => {
  it("keeps the auto-fix decider actorless", async () => {
    const source = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");

    // The decider's resolver is actorless at the wiring site, so no call site
    // can widen it to a project-layer credential nobody authorised.
    expect(source).toMatch(/actorless: true/);
  });

  it("gives SessionManager both the attribution resolver and the gate", async () => {
    const source = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");

    const construction = source.slice(source.indexOf("new SessionManager("));
    expect(construction).toMatch(/createCredentialAttributionResolver\(credentialGateDeps\)/);
    expect(construction).toMatch(/createCredentialScopeGateRunner\(credentialGateDeps\)/);
  });
});
