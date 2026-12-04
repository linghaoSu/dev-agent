import { describe, expect, it, vi } from "vitest";

import { enqueueChangeNotice } from "../apps/server/src/modules/project-profile/change-notice.ts";
import { enqueueProfileHarvest } from "../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import { resolveProjectTaskAgent } from "../apps/server/src/project-task-agent.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/**
 * Project-level tasks (profile harvest, its backfill, change notices) pick
 * their agent along: the harvest settings' override → project → group chain
 * (nearest first) → system → deployment default; obeyed under enforce only,
 * as for reviews.
 */

const PROJECT = { id: 42, pathWithNamespace: "org/team/sub/app" };
const enforce = { defaultAgent: "codex" as const };

async function storeWith(rows: Array<[{ scopeKind: "project" | "group" | "system"; scopeRef?: string }, "codex" | "claude" | "opencode" | "cursor"]>) {
  const store = new InMemoryStore();
  for (const [scope, agent] of rows) {
    await store.upsertRunPreference(scope, { defaultAgent: agent });
  }
  return store;
}

describe("resolveProjectTaskAgent", () => {
  it("takes the harvest settings' override over every layer", async () => {
    const store = await storeWith([[{ scopeKind: "project", scopeRef: "42" }, "claude"]]);
    expect(await resolveProjectTaskAgent({ store, config: enforce }, { project: PROJECT, override: "cursor" }))
      .toEqual({ agent: "cursor", source: { source: "explicit" } });
  });

  it("takes the project's run preference before any group or the system", async () => {
    const store = await storeWith([
      [{ scopeKind: "system" }, "opencode"],
      [{ scopeKind: "group", scopeRef: "org" }, "cursor"],
      [{ scopeKind: "project", scopeRef: "42" }, "claude"],
    ]);
    expect(await resolveProjectTaskAgent({ store, config: enforce }, { project: PROJECT }))
      .toMatchObject({ agent: "claude", source: { source: "project", ref: "42" } });
  });

  it("walks the group chain nearest first", async () => {
    const store = await storeWith([
      [{ scopeKind: "system" }, "opencode"],
      [{ scopeKind: "group", scopeRef: "org" }, "cursor"],
      [{ scopeKind: "group", scopeRef: "org/team" }, "claude"],
    ]);
    expect(await resolveProjectTaskAgent({ store, config: enforce }, { project: PROJECT }))
      .toMatchObject({ agent: "claude", source: { source: "group", ref: "org/team" } });
    const outer = await storeWith([[{ scopeKind: "system" }, "opencode"], [{ scopeKind: "group", scopeRef: "org" }, "cursor"]]);
    expect(await resolveProjectTaskAgent({ store: outer, config: enforce }, { project: PROJECT }))
      .toMatchObject({ agent: "cursor", source: { source: "group", ref: "org" } });
  });

  it("falls to the system row, then to the deployment default when no layer sets an agent", async () => {
    const system = await storeWith([[{ scopeKind: "system" }, "opencode"]]);
    expect(await resolveProjectTaskAgent({ store: system, config: enforce }, { project: PROJECT }))
      .toMatchObject({ agent: "opencode", source: { source: "system" } });
    expect(await resolveProjectTaskAgent({ store: new InMemoryStore(), config: enforce }, { project: PROJECT }))
      .toEqual({ agent: "codex", source: { source: "deployment" } });
  });

  it("ignores an override that is not an agent name", async () => {
    const store = await storeWith([[{ scopeKind: "project", scopeRef: "42" }, "claude"]]);
    expect(await resolveProjectTaskAgent({ store, config: enforce }, { project: PROJECT, override: "gpt" }))
      .toMatchObject({ agent: "claude", source: { source: "project" } });
  });

  it("falls back to the deployment default when the preference lookup fails", async () => {
    const store = { listRunPreferences: vi.fn(async () => { throw new Error("db down"); }) };
    const warn = vi.fn();
    expect(await resolveProjectTaskAgent({ store, config: enforce, logger: { warn } }, { project: PROJECT }))
      .toEqual({ agent: "codex", source: { source: "deployment" } });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("enqueueing project-level tasks", () => {
  const gitlab = { getProject: vi.fn(async () => ({ id: PROJECT.id, path_with_namespace: PROJECT.pathWithNamespace })) };

  it("creates a harvest with the project's agent under enforce, and with the override when one is set", async () => {
    const store = await storeWith([[{ scopeKind: "group", scopeRef: "org/team/sub" }, "claude"]]);
    const now = new Date("2026-11-20T03:00:00.000Z");
    const deps = { store, gitlab, tasks: taskEnqueuePort({ store, enqueue: async () => undefined }), config: enforce };
    const agentOf = (result: Awaited<ReturnType<typeof enqueueProfileHarvest>>) => ("refused" in result ? result.refused : result.task.agent);
    expect(agentOf(await enqueueProfileHarvest(deps, { state: { projectId: PROJECT.id }, now }))).toBe("claude");
    expect(agentOf(await enqueueProfileHarvest(deps, { state: { projectId: PROJECT.id }, now, backfill: { batch: 1, attempt: 0 } }))).toBe("claude");
    expect(agentOf(await enqueueProfileHarvest(deps, { state: { projectId: PROJECT.id, modelOverride: { agent: "cursor" } }, now, manual: {} }))).toBe("cursor");
  });

  it("creates a change notice with the project's agent under enforce", async () => {
    const store = await storeWith([[{ scopeKind: "project", scopeRef: "42" }, "claude"]]);
    vi.spyOn(store, "listExportChangeSets").mockResolvedValue([
      { id: "s", projectId: PROJECT.id, mergeRequestIid: 7, items: [{ changeId: "c" }], impact: { c: { projects: 1 } } } as never,
    ]);
    const result = await enqueueChangeNotice(
      { store, tasks: taskEnqueuePort({ store, enqueue: async () => undefined }), defaultAgent: "codex" },
      { project: PROJECT, mergeRequestIid: 7, now: new Date("2026-11-20T03:00:00.000Z"), manual: {} },
    );
    expect(result.status).toBe("queued");
    expect(result.status === "queued" && result.task.agent).toBe("claude");
  });
});
