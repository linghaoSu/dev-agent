import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import {
  KNOWN_INACTIVE_GITLAB_STATES,
  credentialDisabledAuditRecord,
  ownerVerdictOf,
  runCredentialOwnerSweepOnce,
  startCredentialOwnerSweep,
  type CredentialOwnerSweepGitLab,
  type CredentialOwnerSweepLogger,
} from "../apps/server/src/credential-owner-sweep.ts";
import { createCredentialContainerInvalidator } from "../apps/server/src/credential-container-invalidation.ts";
import { auditForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";

interface LogEntry {
  level: "info" | "warn" | "error";
  obj: unknown;
  msg: string;
}

function createLogger(): CredentialOwnerSweepLogger & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  return {
    entries,
    info: (obj, msg) => entries.push({ level: "info", obj, msg }),
    warn: (obj, msg) => entries.push({ level: "warn", obj, msg }),
    error: (obj, msg) => entries.push({ level: "error", obj, msg }),
  };
}

async function seedCredential(
  store: InMemoryStore,
  patch: Partial<AgentCredentialRecord> = {},
): Promise<AgentCredentialRecord> {
  return store.createCredential({
    agent: "codex",
    method: "apikey",
    label: patch.label ?? "seed",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    ...patch,
  } as never);
}

function gitlabReturning(
  users: Record<number, { state?: string } | undefined | Error>,
): CredentialOwnerSweepGitLab & { getUser: ReturnType<typeof vi.fn> } {
  const getUser = vi.fn(async (userId: number) => {
    const entry = users[userId];
    if (entry instanceof Error) throw entry;
    return entry;
  });
  return { getUser };
}

function sweepConfig(patch: {
  enabled?: boolean;
  intervalMs?: number;
  initialDelayMs?: number;
} = {}): Pick<AppConfig, "credentialOwnerSweep"> {
  return {
    credentialOwnerSweep: {
      enabled: patch.enabled ?? true,
      intervalMs: patch.intervalMs ?? 86_400_000,
      initialDelayMs: patch.initialDelayMs ?? 300_000,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ownerVerdictOf", () => {
  it("treats an active owner as active", () => {
    expect(ownerVerdictOf({ state: "active" })).toEqual({ kind: "active" });
  });

  it.each(KNOWN_INACTIVE_GITLAB_STATES)("disables on the known inactive state %s", (state) => {
    expect(ownerVerdictOf({ state })).toEqual({ kind: "disabled", reason: "owner_blocked" });
  });

  it("reads a missing user as a deleted owner", () => {
    expect(ownerVerdictOf(undefined)).toEqual({ kind: "disabled", reason: "owner_deleted" });
  });

  // Fail-open on purpose: the sweep writes a persisted column, so an unknown
  // state must never be turned into a permanent disable.
  it.each([{ state: "" }, {}, { state: "awaiting_review" }, { state: "ACTIVE" }])(
    "skips the unrecognised owner state %o",
    (user) => {
      expect(ownerVerdictOf(user)).toEqual({ kind: "skip" });
    },
  );

  it.each([
    { status: 500 },
    { status: 503 },
    { status: 403 },
    new Error("socket hang up"),
  ])("skips when the lookup fails with %o", (error) => {
    expect(ownerVerdictOf(undefined, error)).toEqual({ kind: "skip" });
  });
});

describe("runCredentialOwnerSweepOnce", () => {
  it("disables every credential of a blocked owner and audits each one", async () => {
    const store = new InMemoryStore();
    const first = await seedCredential(store, { label: "one" });
    const second = await seedCredential(store, { label: "two" });
    const gitlab = gitlabReturning({ 7: { state: "blocked" } });

    const result = await runCredentialOwnerSweepOnce({ store, gitlab });

    expect(result).toMatchObject({ scanned: 2, ownersQueried: 1, disabledBlocked: 2, disabledDeleted: 0 });
    for (const id of [first.id, second.id]) {
      expect((await store.getCredential(id))?.disabledReason).toBe("owner_blocked");
    }
    const events = (await store.listAuditEvents({})).filter((event) => event.action === "credential_disabled");
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.source).toBe("system");
      expect(event.projectId).toBe(0);
      expect(event.taskId).toBeUndefined();
      expect([first.id, second.id]).toContain(event.credentialId);
      expect(JSON.parse(event.result)).toMatchObject({
        via: "owner-sweep",
        disabledReason: "owner_blocked",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
        ownerState: "blocked",
      });
      expect(event.result).not.toContain("one");
      expect(event.result).not.toContain("two");
    }
  });

  it("invalidates each disabled credential's containers, cancelling before stopping", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    await store.upsertMergeRequestLifecycle({
      projectId: 900,
      mergeRequestIid: 3,
      containerId: "ci-agent-mr-900-3",
      workspacePath: "/ws/900-3",
      status: "OPEN",
      credentialId: credential.id,
    });
    const calls: string[] = [];
    const invalidator = createCredentialContainerInvalidator({
      store,
      runner: {
        stopPersistentContainer: async (name: string) => {
          calls.push(`stop:${name}`);
        },
      } as never,
      cancelActiveTasks: async (projectId, iid, generation) => {
        calls.push(`cancel:${projectId}/${iid}/${generation}`);
      },
    });

    const result = await runCredentialOwnerSweepOnce({
      store,
      gitlab: gitlabReturning({ 7: { state: "blocked" } }),
      onCredentialDisabled: async (id) => {
        await invalidator.invalidate({ credentialId: id, trigger: "disabled" });
      },
    });

    expect(result).toMatchObject({ disabledBlocked: 1, invalidationFailures: 0 });
    expect(calls).toEqual(["cancel:900/3/1", "stop:ci-agent-mr-900-3"]);
  });

  it("counts a failing invalidation without blocking the remaining credentials", async () => {
    const store = new InMemoryStore();
    const first = await seedCredential(store, { label: "one" });
    const second = await seedCredential(store, { label: "two" });
    const logger = createLogger();

    const result = await runCredentialOwnerSweepOnce({
      store,
      gitlab: gitlabReturning({ 7: { state: "blocked" } }),
      logger,
      onCredentialDisabled: async () => {
        throw new Error("docker down");
      },
    });

    expect(result).toMatchObject({ disabledBlocked: 2, invalidationFailures: 2 });
    for (const id of [first.id, second.id]) {
      expect((await store.getCredential(id))?.disabledReason).toBe("owner_blocked");
    }
  });

  it("records a deleted owner when GitLab answers 404", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    const gitlab = gitlabReturning({ 7: undefined });

    const result = await runCredentialOwnerSweepOnce({ store, gitlab });

    expect(result).toMatchObject({ disabledDeleted: 1, disabledBlocked: 0 });
    expect((await store.getCredential(credential.id))?.disabledReason).toBe("owner_deleted");
    const event = (await store.listAuditEvents({})).find((e) => e.action === "credential_disabled")!;
    expect(JSON.parse(event.result)).toMatchObject({ disabledReason: "owner_deleted" });
    expect(JSON.parse(event.result).ownerState).toBeUndefined();
  });

  it("skips the owner on a GitLab 5xx and disables on the next round", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    const updateCredential = vi.spyOn(store, "updateCredential");
    const failing = gitlabReturning({ 7: Object.assign(new Error("boom"), { status: 503 }) });
    const logger = createLogger();

    const first = await runCredentialOwnerSweepOnce({ store, gitlab: failing, logger });
    expect(first).toMatchObject({ skippedOwners: 1, disabledBlocked: 0 });
    expect(updateCredential).not.toHaveBeenCalled();
    expect(await store.listAuditEvents({})).toHaveLength(0);
    expect(logger.entries.filter((entry) => entry.level === "warn")).toHaveLength(1);

    const second = await runCredentialOwnerSweepOnce({ store, gitlab: gitlabReturning({ 7: { state: "blocked" } }) });
    expect(second).toMatchObject({ disabledBlocked: 1, skippedOwners: 0 });
    expect((await store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");
  });

  it("queries an owner once no matter how many credentials they hold", async () => {
    const store = new InMemoryStore();
    await seedCredential(store, { label: "a" });
    await seedCredential(store, { label: "b" });
    await seedCredential(store, { label: "c" });
    const gitlab = gitlabReturning({ 7: { state: "active" } });

    await runCredentialOwnerSweepOnce({ store, gitlab });

    expect(gitlab.getUser).toHaveBeenCalledTimes(1);
  });

  /**
   * 置位只改列。进行中的交互登录容器（#82 P2-9）仍以 RW 挂着该凭证目录，
   * 不在这里停掉就会一直写到自己的 10 分钟超时为止。
   */
  it("runs the disabled hook once per newly disabled credential", async () => {
    const store = new InMemoryStore();
    const first = await seedCredential(store, { label: "one" });
    const second = await seedCredential(store, { label: "two", disabledReason: "manual" });
    const disabled: string[] = [];
    const onCredentialDisabled = async (id: string): Promise<void> => {
      disabled.push(id);
    };

    await runCredentialOwnerSweepOnce({
      store,
      gitlab: gitlabReturning({ 7: { state: "blocked" } }),
      onCredentialDisabled,
    });

    expect(disabled).toEqual([first.id]);
    expect(second.id).not.toBe(first.id);
  });

  it("keeps the credential disabled when the hook throws", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    const logger = createLogger();

    const result = await runCredentialOwnerSweepOnce({
      store,
      gitlab: gitlabReturning({ 7: { state: "blocked" } }),
      onCredentialDisabled: async () => {
        throw new Error("docker unreachable");
      },
      logger,
    });

    expect(result).toMatchObject({ disabledBlocked: 1 });
    expect((await store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");
  });

  it("leaves an already-disabled credential alone", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store, { disabledReason: "manual" });
    const gitlab = gitlabReturning({ 7: { state: "blocked" } });
    const updateCredential = vi.spyOn(store, "updateCredential");

    const result = await runCredentialOwnerSweepOnce({ store, gitlab });

    expect(gitlab.getUser).not.toHaveBeenCalled();
    expect(updateCredential).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ownersQueried: 0 });
    expect((await store.getCredential(credential.id))?.disabledReason).toBe("manual");
    expect(await store.listAuditEvents({})).toHaveLength(0);
  });

  it("re-reads the row and skips when another writer disabled it first", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    const gitlab = gitlabReturning({ 7: { state: "blocked" } });
    vi.spyOn(store, "getCredential").mockResolvedValue({
      ...credential,
      disabledReason: "manual",
    });
    const updateCredential = vi.spyOn(store, "updateCredential");

    const result = await runCredentialOwnerSweepOnce({ store, gitlab });

    expect(updateCredential).not.toHaveBeenCalled();
    expect(result).toMatchObject({ disabledBlocked: 0 });
    expect(await store.listAuditEvents({})).toHaveLength(0);
  });

  it("keeps the credential disabled when the audit write fails", async () => {
    const store = new InMemoryStore();
    const first = await seedCredential(store, { label: "one" });
    const second = await seedCredential(store, { label: "two" });
    const gitlab = gitlabReturning({ 7: { state: "blocked" } });
    const logger = createLogger();
    vi.spyOn(store, "createAuditEvent").mockRejectedValueOnce(new Error("audit down"));

    const result = await runCredentialOwnerSweepOnce({ store, gitlab, logger });

    expect(result).toMatchObject({ auditFailures: 1, disabledBlocked: 2 });
    expect((await store.getCredential(first.id))?.disabledReason).toBe("owner_blocked");
    expect((await store.getCredential(second.id))?.disabledReason).toBe("owner_blocked");
    expect(logger.entries.some((entry) => entry.level === "error")).toBe(true);
  });

  /**
   * listAllCredentialSummaries orders deterministically, so an unguarded throw
   * would stall on the same row every round and starve every owner behind it.
   */
  it("keeps sweeping the remaining owners when one credential fails to update", async () => {
    const store = new InMemoryStore();
    const stuck = await seedCredential(store, { label: "stuck" });
    const later = await seedCredential(store, { label: "later", ownerGitlabUserId: 9, ownerUsername: "bob" });
    const gitlab = gitlabReturning({ 7: { state: "blocked" }, 9: { state: "blocked" } });
    const logger = createLogger();
    const realUpdate = store.updateCredential.bind(store);
    vi.spyOn(store, "updateCredential").mockImplementation(async (id, patch) => {
      if (id === stuck.id) throw new Error("row vanished");
      return realUpdate(id, patch);
    });

    const result = await runCredentialOwnerSweepOnce({ store, gitlab, logger });

    expect(result).toMatchObject({ updateFailures: 1, disabledBlocked: 1, ownersQueried: 2 });
    expect((await store.getCredential(stuck.id))?.disabledReason).toBeUndefined();
    expect((await store.getCredential(later.id))?.disabledReason).toBe("owner_blocked");
    expect(await store.listAuditEvents({})).toHaveLength(1);
    expect(logger.entries.some((entry) => entry.level === "error")).toBe(true);
  });

  it("skips a credential whose re-read throws and still handles the rest", async () => {
    const store = new InMemoryStore();
    const broken = await seedCredential(store, { label: "broken" });
    const ok = await seedCredential(store, { label: "ok" });
    const gitlab = gitlabReturning({ 7: { state: "blocked" } });
    const realGet = store.getCredential.bind(store);
    vi.spyOn(store, "getCredential").mockImplementation(async (id) => {
      if (id === broken.id) throw new Error("db down");
      return realGet(id);
    });

    const result = await runCredentialOwnerSweepOnce({ store, gitlab });

    expect(result).toMatchObject({ updateFailures: 1, disabledBlocked: 1 });
    expect(await store.listAuditEvents({})).toHaveLength(1);
    expect((await store.listAllCredentialSummaries()).find((row) => row.id === ok.id)?.disabledReason)
      .toBe("owner_blocked");
  });

  it("invalidates the owner's cache once after disabling, and never otherwise", async () => {    const store = new InMemoryStore();
    await seedCredential(store, { label: "a" });
    await seedCredential(store, { label: "b" });
    const cache = { invalidateOwner: vi.fn() };

    await runCredentialOwnerSweepOnce({ store, gitlab: gitlabReturning({ 7: { state: "blocked" } }), cache });
    expect(cache.invalidateOwner.mock.calls).toEqual([[7]]);

    cache.invalidateOwner.mockClear();
    const other = new InMemoryStore();
    await seedCredential(other);
    await runCredentialOwnerSweepOnce({ store: other, gitlab: gitlabReturning({ 7: { state: "active" } }), cache });
    await runCredentialOwnerSweepOnce({
      store: other,
      gitlab: gitlabReturning({ 7: Object.assign(new Error("boom"), { status: 500 }) }),
      cache,
    });
    expect(cache.invalidateOwner).not.toHaveBeenCalled();
  });

  it("does not re-enable a credential when the owner becomes active again", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    await runCredentialOwnerSweepOnce({ store, gitlab: gitlabReturning({ 7: { state: "blocked" } }) });
    await runCredentialOwnerSweepOnce({ store, gitlab: gitlabReturning({ 7: { state: "active" } }) });

    expect((await store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");
  });

  it.each([0, -1, Number.NaN])("never looks up the sentinel owner id %s", async (ownerGitlabUserId) => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store, { ownerGitlabUserId });
    const gitlab = gitlabReturning({});
    const updateCredential = vi.spyOn(store, "updateCredential");
    const logger = createLogger();

    const result = await runCredentialOwnerSweepOnce({ store, gitlab, logger });

    expect(gitlab.getUser).not.toHaveBeenCalled();
    expect(updateCredential).not.toHaveBeenCalled();
    expect(result).toMatchObject({ skippedSentinelOwners: 1, ownersQueried: 0 });
    expect(await store.listAuditEvents({})).toHaveLength(0);
    expect((await store.getCredential(credential.id))?.disabledReason).toBeUndefined();
    expect(logger.entries.filter((entry) => entry.level === "warn")).toHaveLength(1);
  });
});

describe("credential_disabled through the operator API projection", () => {
  it("keeps credentialId and result, and tolerates a missing actor", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    await runCredentialOwnerSweepOnce({ store, gitlab: gitlabReturning({ 7: { state: "blocked" } }) });
    const event = (await store.listAuditEvents({})).find((e) => e.action === "credential_disabled")!;

    const projected = auditForOperatorApi(event);

    expect(projected.credentialId).toBe(credential.id);
    expect(projected.result).toBe(event.result);
    expect(projected.actor).toBeUndefined();
  });
});

describe("credentialDisabledAuditRecord", () => {
  it("omits ownerState when GitLab gave none", () => {
    const record = credentialDisabledAuditRecord({
      credential: { id: "cred-1", ownerGitlabUserId: 7, ownerUsername: "alice" },
      disabledReason: "owner_deleted",
    });
    expect(record).toMatchObject({ action: "credential_disabled", source: "system", projectId: 0 });
    expect(record.ownerUsername).toBe("alice");
    expect(JSON.parse(record.result)).toEqual({
      via: "owner-sweep",
      disabledReason: "owner_deleted",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    });
  });
});

describe("startCredentialOwnerSweep", () => {
  it("waits out the initial delay, then runs on every interval, and stops on demand", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    await seedCredential(store);
    const gitlab = gitlabReturning({ 7: { state: "active" } });

    const stop = startCredentialOwnerSweep({
      store,
      gitlab,
      config: sweepConfig({ initialDelayMs: 1_000, intervalMs: 10_000 }),
    });

    expect(gitlab.getUser).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(2);
  });

  it("runs nothing when stopped before the first sweep", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    await seedCredential(store);
    const gitlab = gitlabReturning({ 7: { state: "active" } });

    const stop = startCredentialOwnerSweep({
      store,
      gitlab,
      config: sweepConfig({ initialDelayMs: 1_000, intervalMs: 10_000 }),
    });
    stop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(gitlab.getUser).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not re-enter while a sweep is still running", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    await seedCredential(store);
    let release: (() => void) | undefined;
    const gitlab = {
      getUser: vi.fn(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { state: "active" };
      }),
    };

    const stop = startCredentialOwnerSweep({
      store,
      gitlab,
      config: sweepConfig({ initialDelayMs: 1_000, intervalMs: 10_000 }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(1);

    release?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(2);
    stop();
  });

  /**
   * The returned stop() is what index.ts wires into the shutdown path; it must
   * clear both the delayed first run and the steady-state interval, and stay
   * safe to call twice.
   */
  it.each([
    { label: "before the first run", advanceMs: 400 },
    { label: "after the interval is armed", advanceMs: 1_500 },
  ])("stop() clears every timer $label", async ({ advanceMs }) => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    await seedCredential(store);
    const gitlab = gitlabReturning({ 7: { state: "active" } });

    const stop = startCredentialOwnerSweep({
      store,
      gitlab,
      config: sweepConfig({ initialDelayMs: 1_000, intervalMs: 10_000 }),
    });
    await vi.advanceTimersByTimeAsync(advanceMs);
    const callsBeforeStop = gitlab.getUser.mock.calls.length;

    stop();
    stop();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(gitlab.getUser).toHaveBeenCalledTimes(callsBeforeStop);
  });

  it("reports a failed round and keeps the timer alive", async () => {    vi.useFakeTimers();
    const store = new InMemoryStore();
    const onError = vi.fn();
    vi.spyOn(store, "listAllCredentialSummaries")
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce([]);

    const stop = startCredentialOwnerSweep({
      store,
      gitlab: gitlabReturning({}),
      config: sweepConfig({ initialDelayMs: 1_000, intervalMs: 10_000 }),
      onError,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onError).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.listAllCredentialSummaries).toHaveBeenCalledTimes(2);
    stop();
  });

  it.each([
    { label: "switch off", enabled: false },
  ])("registers no timer with $label", async ({ enabled }) => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    await seedCredential(store);
    const gitlab = gitlabReturning({ 7: { state: "blocked" } });
    const updateCredential = vi.spyOn(store, "updateCredential");

    const stop = startCredentialOwnerSweep({
      store,
      gitlab,
      config: sweepConfig({ enabled, initialDelayMs: 1_000, intervalMs: 10_000 }),
    });

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(gitlab.getUser).not.toHaveBeenCalled();
    expect(updateCredential).not.toHaveBeenCalled();
    stop();
    stop();
  });
});
