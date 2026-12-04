import { describe, expect, it, vi } from "vitest";

import type { AgentName } from "../packages/shared/src/index.ts";

/**
 * The obey branch's unknown-agent fallback (resolveObeying's isAgentName
 * guard) is defense-in-depth: the real `resolveRunPreference` validates every
 * row, so a bogus agent can only reach the gate through a broken resolver —
 * a regression, or a hand-rolled fake in a downstream embedder. This file
 * mocks JUST that function (everything else in the module stays real), makes
 * it return an unknown agent name, and asserts the gate falls back to the
 * launch agent instead of threading the bogus name into the credential
 * lookup or the created task's snapshot.
 */

const stub = vi.hoisted(() => ({
  /** When set, the mocked resolver returns it verbatim as the resolved agent. */
  agent: undefined as unknown,
}));

vi.mock("../apps/server/src/preference-resolver.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../apps/server/src/preference-resolver.ts")>();
  return {
    ...actual,
    resolveRunPreference: vi.fn(async (input: unknown) => {
      if (stub.agent !== undefined) {
        return {
          agent: stub.agent as AgentName,
          agentSource: { source: "project", ref: "9" },
          chain: [],
        };
      }
      return await actual.resolveRunPreference(input as never);
    }),
  };
});

import { createTaskLaunchGate, type LaunchIntent } from "../apps/server/src/task-launch-request.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const PROJECT = { id: 9, pathWithNamespace: "a/b/proj" };
const MERGE_REQUEST = { iid: 4, sourceBranch: "feat", targetBranch: "main", title: "t", webUrl: "u" };

describe("obey branch unknown-agent fallback", () => {
  it("falls back to the launch agent when the resolver smuggles an unknown name", async () => {
    stub.agent = "not-an-agent";
    try {
      const store = new InMemoryStore();
      const credential = await store.createCredential({
        agent: "claude",
        method: "apikey",
        label: "super-secret-label",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      });
      await store.createCredentialBinding({
        credentialId: credential.id,
        targetKind: "project",
        targetRef: "9",
        boundByUserId: 1,
      });

      const logs: { level: string; message: string }[] = [];
      const gate = createTaskLaunchGate({
        config: {},
        store,
        gitlab: {
          getUser: async (userId: number) => ({ id: userId, username: "alice", state: "active" }),
          getProjectMemberAll: async () => ({ access_level: 40 }),
          getGroupMemberAll: async () => ({ access_level: 40 }),
        },
        cache: createCredentialResolverCache(),
        logger: {
          info: (message) => logs.push({ level: "info", message }),
          warn: (_obj, message) => logs.push({ level: "warn", message }),
        },
        // No memo: a cached verdict from an earlier test run must not mask
        // the fallback under test.
        memoTtlMs: 0,
      });

      const intent: LaunchIntent = {
        project: PROJECT,
        mergeRequest: MERGE_REQUEST,
        agent: "claude",
        trigger: "SLASH_REVIEW",
        explicit: {},
        triggerActor: { gitlabUserId: 7, username: "alice" },
        headSha: "sha-1",
      };

      const result = await gate.preflight(intent);
      expect(result.admit).toBe(true);
      if (!result.admit) return;
      // The bogus name never reached the credential lookup: the launch
      // agent's credential won and the snapshot names the launch agent.
      expect(result.payload.providerPreResolved?.agent).toBe("claude");
      expect(result.payload.providerPreResolved?.credentialId).toBe(credential.id);
      // Recorded disagreements belong to the obeyed/mismatched worlds; a
      // fallback is neither, so the field stays absent.
      expect(result.payload.providerPreResolved).not.toHaveProperty("preferenceAgentMismatch");
      // And the drop is visible rather than silent.
      expect(logs.some((entry) => entry.level === "warn" && entry.message.includes("unknown agent"))).toBe(true);
    } finally {
      stub.agent = undefined;
    }
  });
});
