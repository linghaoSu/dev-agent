import { describe, expect, it } from "vitest";
import { InMemoryStore } from "../apps/server/src/store.ts";

describe("audit store", () => {
  it("queries events by task, user, project, and time", async () => {
    const store = new InMemoryStore();
    const event = await store.createAuditEvent({
      actor: { gitlabUserId: 7, username: "alice" },
      action: "plan_approve",
      source: "plannotator",
      result: "queued",
      taskId: "task-1",
      projectId: 1001,
      issueIid: 49,
    });
    expect(await store.listAuditEvents({
      taskId: "task-1",
      actorGitLabUserId: 7,
      projectId: 1001,
      from: event.createdAt,
      to: event.createdAt,
    })).toEqual([event]);
    expect(await store.listAuditEvents({ actorUsername: "other" })).toEqual([]);
  });
});
