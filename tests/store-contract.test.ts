import { describe, expect, it } from "vitest";

import { InMemoryStore, type AuditEvent } from "../apps/server/src/store.ts";
import { defineDependencyStoreContract } from "./helpers/dependency-store-contract.ts";
import { defineProfileStoreContract } from "./helpers/profile-store-contract.ts";
import { defineTaskStoreContract } from "./helpers/task-store-contract.ts";

defineTaskStoreContract({
  name: "memory",
  createStore: () => {
    const store = new InMemoryStore();
    return {
      store,
      // The map is private to production callers; the contract's
      // same-millisecond cases have no other way to pin a `createdAt`.
      pinAuditCreatedAt: async (ids, iso) => {
        const events = (store as unknown as { auditEvents: Map<string, AuditEvent> }).auditEvents;
        for (const id of ids) {
          const event = events.get(id);
          if (event) events.set(id, { ...event, createdAt: iso });
        }
      },
    };
  },
});

defineDependencyStoreContract({ name: "InMemoryStore", createStore: () => new InMemoryStore() });
defineProfileStoreContract({ name: "InMemoryStore", createStore: () => new InMemoryStore() });

// Moved from tests/prisma-store.test.ts, whose prisma half now runs on PostgreSQL in tests/prisma-store.integration.test.ts.
describe("InMemoryStore", () => {
  it.each(["memory"] as const)("advances a %s lifecycle HEAD only while it still records the expected HEAD", async _kind => {
    const store = new InMemoryStore();
    const base = { projectId: 123, mergeRequestIid: 45, generation: 1, containerId: "", workspacePath: "/workspace/prepared", status: "OPEN" as const };
    const created = await store.upsertMergeRequestLifecycle({ ...base, headSha: "sha-a", activeTaskId: "active-task", activeHeadSha: "sha-a" });

    const stale = await store.upsertMergeRequestLifecycle({ ...base, headSha: "sha-b", onlyIfHeadSha: "sha-other" });
    expect(stale).toEqual(created);
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(created);

    const advanced = await store.upsertMergeRequestLifecycle({ ...base, headSha: "sha-b", onlyIfHeadSha: "sha-a" });
    expect(advanced).toMatchObject({ headSha: "sha-b", generation: 1, activeTaskId: "active-task", activeHeadSha: "sha-a", status: "OPEN" });
    expect(advanced).not.toHaveProperty("onlyIfHeadSha");
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(advanced);
  });
});
