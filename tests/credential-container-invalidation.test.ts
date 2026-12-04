import { describe, expect, it } from "vitest";

import {
  createCredentialContainerInvalidator,
  type CredentialContainerInvalidationStore,
} from "../apps/server/src/credential-container-invalidation.ts";
import type { AuditEvent, CreateAuditEventInput, MergeRequestLifecycle } from "../apps/server/src/store.ts";

function lifecycle(overrides: Partial<MergeRequestLifecycle> = {}): MergeRequestLifecycle {
  return {
    key: "1:1",
    projectId: 1,
    mergeRequestIid: 1,
    generation: 1,
    generationStartedAt: "2024-01-01T00:00:00.000Z",
    containerId: "ci-agent-mr-1-1-1",
    workspacePath: "/ws/1",
    status: "OPEN",
    updatedAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

interface Harness {
  store: CredentialContainerInvalidationStore;
  audits: CreateAuditEventInput[];
  calls: string[];
  stopped: string[];
}

function harness(rows: MergeRequestLifecycle[], options: { auditThrows?: boolean } = {}): Harness {
  const audits: CreateAuditEventInput[] = [];
  const calls: string[] = [];
  const stopped: string[] = [];
  return {
    audits,
    calls,
    stopped,
    store: {
      async listOpenMergeRequestLifecyclesByCredential(credentialId: string) {
        calls.push(`list:${credentialId}`);
        return rows;
      },
      async createAuditEvent(input: CreateAuditEventInput) {
        if (options.auditThrows) throw new Error("audit down");
        audits.push(input);
        return { ...input, id: "a1", createdAt: "2024-01-01T00:00:00.000Z" } as AuditEvent;
      },
    },
  };
}

function invalidator(
  h: Harness,
  overrides: { stop?: (name: string) => Promise<void>; cancel?: () => Promise<void> } = {},
) {
  return createCredentialContainerInvalidator({
    store: h.store,
    runner: {
      stopPersistentContainer: async (name: string) => {
        h.calls.push(`stop:${name}`);
        if (overrides.stop) return overrides.stop(name);
        h.stopped.push(name);
      },
    } as never,
    cancelActiveTasks: async (projectId, iid, generation) => {
      h.calls.push(`cancel:${projectId}/${iid}/${generation}`);
      if (overrides.cancel) return overrides.cancel();
    },
  });
}

describe("createCredentialContainerInvalidator", () => {
  it("writes one dedicated audit action per invalidation, never a business action", async () => {
    for (const trigger of ["unbind", "disabled", "delete"] as const) {
      const h = harness([lifecycle(), lifecycle({ key: "1:2", mergeRequestIid: 2 })]);
      await invalidator(h).invalidate({ credentialId: "cred-1", trigger });
      expect(h.audits).toHaveLength(1);
      expect(h.audits[0]!.action).toBe("credential_containers_invalidated");
      expect(h.audits.map((a) => a.action)).not.toContain("credential_unbind");
      expect(h.audits.map((a) => a.action)).not.toContain("credential_disabled");
      expect(h.audits.map((a) => a.action)).not.toContain("credential_delete");
      expect(h.audits[0]!.source).toBe("system");
      expect(h.audits[0]!.projectId).toBe(0);
      expect(h.audits[0]!.credentialId).toBe("cred-1");
      expect(JSON.parse(h.audits[0]!.result)).toMatchObject({
        via: "credential-container-invalidation",
        trigger,
        lifecycles: 2,
        stopped: 2,
      });
    }
  });

  it("cancels before stopping under enforce", async () => {
    const h = harness([
      lifecycle({ containerId: "c1" }),
      lifecycle({ key: "1:2", mergeRequestIid: 2, generation: 3, containerId: "c2" }),
    ]);
    const result = await invalidator(h).invalidate({ credentialId: "cred-1", trigger: "unbind" });
    expect(result).toEqual({
      mode: "enforced",
      lifecycles: 2,
      stopped: 2,
      stopFailures: 0,
      cancelFailures: 0,
      auditFailures: 0,
    });
    expect(h.calls).toEqual(["list:cred-1", "cancel:1/1/1", "stop:c1", "cancel:1/2/3", "stop:c2"]);
    expect(JSON.parse(h.audits[0]!.result)).toMatchObject({ trigger: "unbind", stopped: 2 });
  });

  it("uses the caller's snapshot instead of re-querying", async () => {
    const h = harness([]);
    const result = await invalidator(h).invalidate({
      credentialId: "cred-1",
      trigger: "delete",
      lifecycles: [lifecycle({ containerId: "c9" })],
    });
    expect(result.lifecycles).toBe(1);
    expect(h.calls).toEqual(["cancel:1/1/1", "stop:c9"]);
  });

  it("keeps going and never throws when a stop, a cancel or the audit fails", async () => {
    const rows = [
      lifecycle({ containerId: "bad" }),
      lifecycle({ key: "1:2", mergeRequestIid: 2, containerId: "good" }),
    ];
    const stopH = harness(rows);
    const stopResult = await invalidator(stopH, {
      stop: async (name) => {
        if (name === "bad") throw new Error("docker down");
      },
    }).invalidate({ credentialId: "cred-1", trigger: "unbind" });
    expect(stopResult).toMatchObject({ stopped: 1, stopFailures: 1 });
    expect(stopH.calls).toContain("stop:good");

    const cancelH = harness(rows);
    const cancelResult = await invalidator(cancelH, {
      cancel: async () => {
        throw new Error("cancel down");
      },
    }).invalidate({ credentialId: "cred-1", trigger: "unbind" });
    expect(cancelResult).toMatchObject({ cancelFailures: 2, stopped: 2 });

    const auditH = harness(rows, { auditThrows: true });
    const auditResult = await invalidator(auditH).invalidate({
      credentialId: "cred-1",
      trigger: "unbind",
    });
    expect(auditResult).toMatchObject({ auditFailures: 1, stopped: 2 });
  });
});
