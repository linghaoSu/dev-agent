import { describe, expect, it } from "vitest";
import {
  actorIdentityFromGitLabUser,
  resolveActorWriteAuth,
  resolveGitLabActor,
  resolveTaskGitIdentity,
  type ActorWriteAuthUser,
} from "../apps/server/src/actor-identity.ts";
import { taskWritesToRepo } from "../apps/server/src/worker-support/issue-plan.ts";
import type { TriggerType } from "../packages/shared/src/types.ts";

const writeScope = (user: Pick<ActorWriteAuthUser, "scopes">) =>
  user.scopes.includes("api") && user.scopes.includes("write_repository");

const authorizedUser = (id: number): ActorWriteAuthUser => ({
  id,
  username: "alice",
  name: "Alice",
  email: "alice@example.test",
  scopes: ["api", "write_repository"],
  accessToken: "tok-alice",
});

describe("actor identity", () => {
  it("uses public email then noreply and rejects multiline identity fields", async () => {
    await expect(resolveGitLabActor(
      { id: 7, username: "alice" },
      "https://gitlab.example.test",
      { getUserByUsername: async () => ({ username: "alice", public_email: "alice@public.test" }) },
    )).resolves.toMatchObject({ email: "alice@public.test" });
    expect(actorIdentityFromGitLabUser(
      { username: "bob", email: "bad@example.test\nInjected: value", name: "Bad\nName" },
      "https://gitlab.example.test",
    )).toMatchObject({
      username: "bob",
      email: "bob@users.noreply.gitlab.example.test",
    });
  });

  it("selects session, approval, trigger, then bot", () => {
    const task = {
      triggerActor: { username: "trigger", email: "trigger@example.test" },
      approvalActor: { username: "approval", email: "approval@example.test" },
    };
    const bot = { name: "bot", email: "bot@example.test" };
    expect(resolveTaskGitIdentity(task, bot, {
      username: "session",
      email: "session@example.test",
    }).source).toBe("session");
    expect(resolveTaskGitIdentity(task, bot).source).toBe("approval");
    expect(resolveTaskGitIdentity({ triggerActor: task.triggerActor }, bot).source).toBe("trigger");
    expect(resolveTaskGitIdentity({}, bot).source).toBe("bot");
  });
});

describe("taskWritesToRepo", () => {
  it("classifies every trigger without leaving write commands on bot credentials", () => {
    const expected: Record<TriggerType, boolean> = {
      MR_ASSIGNED_REVIEW: false,
      MR_UPDATED_REVIEW: false,
      ISSUE_ASSIGNED_PLAN: false,
      ISSUE_PLAN_REVISED: false,
      MR_FIX_PLAN: false,
      MR_FIX_PLAN_REVISED: false,
      MR_FIX_PLAN_APPROVED_IMPLEMENTATION: true,
      MR_REVIEW_FOLLOWUP: true,
      MR_AUTO_FIX: true,
      ISSUE_PLAN_APPROVED_IMPLEMENTATION: true,
      ISSUE_PLANNED_IMPLEMENTATION: true,
      CI_REBASE: true,
      CI_COMMITS: true,
      SLASH_REVIEW: false,
      SLASH_FIX: true,
      SLASH_BATCH: true,
      SESSION_OPEN: false,
      SESSION_CLOSE: false,
      SESSION_ASK: false,
      SKILL_COMMAND: false,
      MR_REVIEW_VIEW: false,
      MR_REVIEW_VIEW_COMPARE: false,
      MR_REVIEW_VIEW_HOVER: false,
      PROFILE_HARVEST: false,
      PROFILE_DEPENDENCY_SCAN: false,
      PROFILE_CHANGE_NOTICE: false,
    };
    for (const [trigger, writes] of Object.entries(expected) as Array<[TriggerType, boolean]>) {
      expect(taskWritesToRepo({ trigger })).toBe(writes);
    }
  });
});

describe("resolveActorWriteAuth", () => {
  const gitlabUrl = "https://gitlab.example.test";
  const approvalActor = { gitlabUserId: 42, username: "alice", email: "alice@example.test" };

  it("returns no_actor when there is no attributable gitlab user id", async () => {
    const resolver = { authenticateUserId: async () => authorizedUser(42) };
    await expect(
      resolveActorWriteAuth({ triggerActor: { username: "nobody" } }, resolver, writeScope, gitlabUrl),
    ).resolves.toMatchObject({ ok: false, reason: "no_actor" });
  });

  it("returns unauthorized when the user has not completed OAuth", async () => {
    const resolver = { authenticateUserId: async () => undefined };
    await expect(
      resolveActorWriteAuth({ approvalActor }, resolver, writeScope, gitlabUrl),
    ).resolves.toMatchObject({ ok: false, reason: "unauthorized", actor: approvalActor });
  });

  it("returns no_write_scope when the token lacks write_repository", async () => {
    const resolver = {
      authenticateUserId: async () => ({ ...authorizedUser(42), scopes: ["read_api"] }),
    };
    await expect(
      resolveActorWriteAuth({ approvalActor }, resolver, writeScope, gitlabUrl),
    ).resolves.toMatchObject({ ok: false, reason: "no_write_scope" });
  });

  it("returns the access token and identity when authorized", async () => {
    const resolver = { authenticateUserId: async (id: number) => authorizedUser(id) };
    await expect(
      resolveActorWriteAuth({ approvalActor }, resolver, writeScope, gitlabUrl),
    ).resolves.toMatchObject({ ok: true, token: "tok-alice", name: "Alice", email: "alice@example.test" });
  });

  it("prefers the approval actor over the trigger actor", async () => {
    const seen: number[] = [];
    const resolver = {
      authenticateUserId: async (id: number) => {
        seen.push(id);
        return authorizedUser(id);
      },
    };
    await resolveActorWriteAuth(
      { approvalActor, triggerActor: { gitlabUserId: 99, username: "bob" } },
      resolver,
      writeScope,
      gitlabUrl,
    );
    expect(seen).toEqual([42]);
  });
});
