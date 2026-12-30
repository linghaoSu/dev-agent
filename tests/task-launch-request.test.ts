import { describe, expect, it, vi } from "vitest";

import {
  DENIED_RECORD_THROTTLE_MS,
  PREFLIGHT_MEMO_TTL_MS,
  PRE_RESOLVE_TIMEOUT_MS,
  buildProviderRequest,
  buildRerunProviderRequest,
  createTaskLaunchGate,
  deniedLaunchBody,
  explicitLaunchFromSourceTask,
  providerPreResolvedFromTask,
  type LaunchIntent,
  type PreflightResult,
  type TaskLaunchGateDeps,
} from "../apps/server/src/task-launch-request.ts";
import { credentialDeniedNoteText } from "../apps/server/src/credential-attribution.ts";
import { createCredentialResolverCache, type CredentialDeniedReason } from "../apps/server/src/credential-resolver.ts";
import { needsTerminalStatusNoteRecovery } from "../apps/server/src/status-note.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { Task } from "../packages/shared/src/index.ts";

const PROJECT = { id: 9, pathWithNamespace: "a/b/proj" };
const MERGE_REQUEST = { iid: 4, sourceBranch: "feat", targetBranch: "main", title: "t", webUrl: "u" };

/**
 * Every `CredentialDeniedReason`, with a setup that makes the resolver produce
 * it. `satisfies Record<CredentialDeniedReason, ...>` is the point: adding a
 * reason to the resolver breaks compilation here instead of silently leaving
 * the new one untested.
 */
interface DeniedCase {
  /** Applied to the harness before resolving. */
  setup: (h: Harness) => Promise<void> | void;
  explicitCredentialId?: string;
}

const DENIED_CASES = {
  no_binding: { setup: () => {} },
  quota_exhausted: {
    setup: async (h) => {
      const id = await h.bindCredential({ targetKind: "project", targetRef: "9" });
      await h.store.updateCredential(id, { quota: { source: "codex", observedAt: h.clock,
        windows: [{ unit: "percent", remaining: 0, minutes: 300, resetsAt: h.clock + 60_000 }] } });
    },
  },
  explicit_not_allowed: {
    setup: async (h) => {
      await h.bindCredential({ targetKind: "project", targetRef: "9" });
    },
    explicitCredentialId: "cred-nonexistent",
  },
  access_check_unavailable: {
    setup: async (h) => {
      await h.bindCredential({ targetKind: "project", targetRef: "9" });
      h.memberError = () => new Error("gitlab unreachable");
    },
  },
  owner_inactive: {
    setup: async (h) => {
      await h.bindCredential({ targetKind: "project", targetRef: "9" });
      h.users[7] = { state: "blocked" };
    },
  },
  owner_lost_access: {
    setup: async (h) => {
      await h.bindCredential({ targetKind: "project", targetRef: "9" });
      h.members["9:7"] = { access_level: 10 };
    },
  },
  owner_not_manager: {
    setup: async (h) => {
      await h.bindCredential({ targetKind: "system" });
      h.agentAuthManagerUsers = ["someone-else"];
    },
  },
} satisfies Record<CredentialDeniedReason, DeniedCase>;

const DENIED_REASONS = Object.keys(DENIED_CASES) as CredentialDeniedReason[];
/** Retryable denials are handed to the worker gate in enforce, not blocked here. */
const BLOCKING_REASONS = DENIED_REASONS.filter((reason) => reason !== "access_check_unavailable");
const deniedCase = (reason: CredentialDeniedReason): DeniedCase => DENIED_CASES[reason];

class Harness {
  readonly store = new InMemoryStore();
  readonly cache = createCredentialResolverCache();
  users: Record<number, { state?: string } | undefined> = {};
  members: Record<string, { access_level?: number } | undefined> = {};
  memberError?: () => unknown;
  userError?: () => unknown;
  agentAuthManagerUsers?: string[];
  clock = 1_700_000_000_000;
  /** Set to keep the credential lookup pending forever, for the timeout case. */
  hangMemberLookup = false;

  readonly logs: { level: "info" | "warn"; message: string }[] = [];
  readonly notes: { taskId: string; body: string }[] = [];
  noteError?: () => unknown;

  readonly getUser = vi.fn(async (userId: number) => {
    if (this.userError) throw this.userError();
    return this.users[userId] ?? { id: userId, state: "active" };
  });

  private readonly memberLookup = async (target: number | string, userId: number) => {
    if (this.hangMemberLookup) return await new Promise<never>(() => {});
    if (this.memberError) throw this.memberError();
    return this.members[`${target}:${userId}`] ?? { access_level: 40 };
  };

  readonly getProjectMemberAll = vi.fn(this.memberLookup);
  readonly getGroupMemberAll = vi.fn(this.memberLookup);

  readonly listCredentialBindingsForTargets = vi.spyOn(this.store, "listCredentialBindingsForTargets");
  readonly listRunPreferences = vi.spyOn(this.store, "listRunPreferences");
  readonly tryCreateTask = vi.spyOn(this.store, "tryCreateTask");
  readonly updateTask = vi.spyOn(this.store, "updateTask");
  readonly addLog = vi.spyOn(this.store, "addLog");

  readonly statusReporter = {
    reportQueued: vi.fn(async () => "note-queued"),
    reportSuppressedStatus: vi.fn(async (task: Task, input: { lines?: string[] }) => {
      if (this.noteError) throw this.noteError();
      this.notes.push({ taskId: task.id, body: (input.lines ?? []).join("\n") });
      return "note-1";
    }),
  };

  async bindCredential(
    target: { targetKind: "project" | "group" | "system"; targetRef?: string },
    overrides: { id?: string; agent?: "claude" | "codex" } = {},
  ): Promise<string> {
    const credential = await this.store.createCredential({
      ...(overrides.id ? { id: overrides.id } : {}),
      agent: overrides.agent ?? "claude",
      method: "apikey",
      label: "super-secret-label",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    });
    await this.store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: target.targetKind,
      ...(target.targetRef === undefined ? {} : { targetRef: target.targetRef }),
      boundByUserId: 1,
    });
    return credential.id;
  }

  gate(overrides: Partial<TaskLaunchGateDeps> = {}) {
    return createTaskLaunchGate({
      config: {
        ...(this.agentAuthManagerUsers ? { agentAuthManagerUsers: this.agentAuthManagerUsers } : {}),
      },
      store: this.store,
      gitlab: {
        getUser: this.getUser,
        getProjectMemberAll: this.getProjectMemberAll,
        getGroupMemberAll: this.getGroupMemberAll,
      },
      cache: this.cache,
      statusReporter: this.statusReporter,
      logger: {
        info: (message) => this.logs.push({ level: "info", message }),
        warn: (_obj, message) => this.logs.push({ level: "warn", message }),
      },
      now: () => this.clock,
      ...overrides,
    });
  }

  intent(overrides: Partial<LaunchIntent> = {}): LaunchIntent {
    return {
      project: PROJECT,
      mergeRequest: MERGE_REQUEST,
      agent: "claude",
      trigger: "SLASH_REVIEW",
      explicit: {},
      triggerActor: { gitlabUserId: 7, username: "alice" },
      headSha: "sha-1",
      ...overrides,
    };
  }

  advance(ms: number) {
    this.clock += ms;
  }

  async auditEvents() {
    return await this.store.listAuditEvents({ projectId: PROJECT.id });
  }
}

function admitted(result: PreflightResult) {
  expect(result.admit).toBe(true);
  return result as Extract<PreflightResult, { admit: true }>;
}

function denied(result: PreflightResult) {
  expect(result.admit).toBe(false);
  return result as Extract<PreflightResult, { admit: false }>;
}

describe("buildProviderRequest", () => {
  it("omits the key entirely when nothing was explicit", () => {
    expect(buildProviderRequest({})).toEqual({});
    expect("providerRequest" in buildProviderRequest({})).toBe(false);
  });

  it("keeps only the fields that were supplied", () => {
    expect(buildProviderRequest({ agent: "claude" })).toEqual({ providerRequest: { agent: "claude" } });
    expect(buildProviderRequest({ model: "m", credentialId: "c1" }))
      .toEqual({ providerRequest: { model: "m", credentialId: "c1" } });
  });

  it("treats blank and whitespace-only strings as unset", () => {
    expect(buildProviderRequest({ model: "  ", effort: "", credentialId: "\t" })).toEqual({});
    expect(buildProviderRequest({ model: "  m  " })).toEqual({ providerRequest: { model: "m" } });
  });
});

describe("explicitLaunchFromSourceTask", () => {
  const sourceTask = {
    agent: "claude",
    payload: { providerRequest: { agent: "claude", model: "m", effort: "high", credentialId: "c1" } },
  };

  it("inherits everything when the agent is unchanged", () => {
    expect(explicitLaunchFromSourceTask(sourceTask))
      .toEqual({ agent: "claude", model: "m", effort: "high", credentialId: "c1" });
  });

  it("drops model/effort but keeps credentialId when the agent changes", () => {
    // A model id only means something to the CLI it was picked for, but an
    // explicit credential follows the person; whether it is still usable is
    // the resolver's call, not this function's.
    expect(explicitLaunchFromSourceTask(sourceTask, { agent: "codex" }))
      .toEqual({ agent: "codex", credentialId: "c1" });
  });

  it("lets overrides win field by field", () => {
    expect(explicitLaunchFromSourceTask(sourceTask, { model: "m2", credentialId: "c2" }))
      .toEqual({ agent: "claude", model: "m2", effort: "high", credentialId: "c2" });
  });

  it("returns only the agent when the source task has no providerRequest", () => {
    expect(explicitLaunchFromSourceTask({ agent: "codex", payload: { webhook: {} } })).toEqual({ agent: "codex" });
  });
});

describe("buildRerunProviderRequest", () => {
  it("carries the legacy provider channel across a rerun", () => {
    // `provider` is not part of ExplicitLaunchRequest, so building from the
    // explicit tuple alone would move a copilot task off that channel the
    // first time anyone clicked "run again".
    expect(buildRerunProviderRequest(
      { payload: { providerRequest: { provider: "copilot", model: "m" } } },
      { agent: "claude", model: "m" },
    )).toEqual({ providerRequest: { agent: "claude", model: "m", provider: "copilot" } });
  });

  it("behaves exactly like buildProviderRequest when the source had no provider", () => {
    expect(buildRerunProviderRequest({ payload: { webhook: {} } }, { agent: "claude" }))
      .toEqual({ providerRequest: { agent: "claude" } });
    expect(buildRerunProviderRequest({ payload: {} }, {})).toEqual({});
  });
});

describe("providerPreResolvedFromTask", () => {
  it("reads a well-formed snapshot and rejects everything else", () => {
    const snapshot = { agent: "claude", model: "m", credentialId: "c1", resolvedAt: "2026-01-01T00:00:00.000Z" };
    expect(providerPreResolvedFromTask({ payload: { providerPreResolved: snapshot } })).toEqual(snapshot);
    for (const payload of [null, [], "x", {}, { providerPreResolved: "x" }, { providerPreResolved: {} }]) {
      expect(providerPreResolvedFromTask({ payload })).toBeUndefined();
    }
    // agent and resolvedAt are the two fields every consumer indexes on, so a
    // snapshot missing either is not a partial read but an unusable one.
    expect(providerPreResolvedFromTask({ payload: { providerPreResolved: { agent: "claude" } } })).toBeUndefined();
    expect(providerPreResolvedFromTask({ payload: { providerPreResolved: { agent: "nope", resolvedAt: "x" } } }))
      .toBeUndefined();
  });

  it("carries the denied detail through", () => {
    const result = providerPreResolvedFromTask({
      payload: {
        providerPreResolved: {
          agent: "claude",
          resolvedAt: "2026-01-01T00:00:00.000Z",
          denied: { reason: "no_binding", retryable: false },
        },
      },
    });
    expect(result?.denied).toEqual({ reason: "no_binding", retryable: false });
  });
});

describe("pre-resolution snapshot", () => {
  it("returns the pre-resolution snapshot without writing any task", async () => {
    const h = new Harness();
    const credentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    const result = admitted(await h.gate().preflight(h.intent()));

    expect(result.payload.providerPreResolved).toMatchObject({
      agent: "claude",
      credentialId,
      ownerUsername: "alice",
      method: "apikey",
      source: "project",
    });
    expect(result.payload.providerPreResolved?.resolvedAt).toBe(new Date(h.clock).toISOString());
    // The snapshot travels back to the call site and is written with the rest
    // of CreateTaskInput.payload; a second write here would race the auto-fix
    // source aggregation.
    expect(h.tryCreateTask).not.toHaveBeenCalled();
    expect(h.updateTask).not.toHaveBeenCalled();
  });
});

describe("enforce mode rejection bookkeeping", () => {
  it("reports a missing AGY account in the Issue before enqueueing and preserves the retry command", async () => {
    const h = new Harness();
    const agent = "addon-agy";
    const gate = h.gate({ config: { codingAgentAddons: [{ id: agent, displayName: "AGY", login: ["apikey", "interactive"],
      image: "example.test/agy@sha256:" + "a".repeat(64) }] } });
    const intent = h.intent({ trigger: "ISSUE_ASSIGNED_PLAN", agent, command: { kind: "issue-plan", agent },
      explicit: { agent }, mergeRequest: undefined, headSha: undefined, issue: { iid: 9, title: "Plan export" } });
    const result = denied(await gate.preflight(intent));
    expect(result.noteText).toContain("Google 交互登录凭证");
    expect(h.notes).toEqual([{ taskId: result.blockedTaskId, body: result.noteText }]);
    expect(await h.store.getTask(result.blockedTaskId!)).toMatchObject({
      status: "BLOCKED_CREDENTIAL_SCOPE", issue: { iid: 9 }, command: intent.command, errorMessage: result.noteText,
    });
  });

  it("admits a successful resolution without creating anything", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    const result = admitted(await h.gate().preflight(h.intent()));
    expect(result.payload.providerPreResolved?.denied).toBeUndefined();
    expect(h.tryCreateTask).not.toHaveBeenCalled();
    expect(h.notes).toHaveLength(0);
  });

  it.each([true, false])("reports the reset and admits only a fresh trigger at that instant, lockAgent=%s", async (lockAgent) => {
    const h = new Harness();
    await DENIED_CASES.quota_exhausted.setup(h);
    const gate = h.gate();
    const intent = h.intent({ lockAgent });
    const reset = new Date(h.clock + 60_000).toISOString();
    const result = denied(await gate.preflight(intent));
    expect(deniedLaunchBody(result)).toMatchObject({ reason: "credential_scope_denied", quotaRetryAt: reset });
    h.advance(59_999);
    expect(denied(await gate.preflight(intent)).quotaRetryAt).toBe(reset);
    expect(h.notes).toHaveLength(1);
    h.advance(1);
    admitted(await gate.preflight(intent));
    expect((await h.store.getTask(result.blockedTaskId!))?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
  });

  it.each(BLOCKING_REASONS)("blocks on %s and records exactly one terminal task", async (reason) => {
    const h = new Harness();
    const spec = deniedCase(reason);
    await spec.setup(h);
    const result = denied(await h.gate().preflight(
      h.intent(spec.explicitCredentialId ? { explicit: { credentialId: spec.explicitCredentialId } } : {}),
    ));

    expect(result.blockedTaskId).toBeDefined();
    const task = await h.store.getTask(result.blockedTaskId!);
    expect(task?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");

    const noteText = reason === "quota_exhausted"
      ? `当前模型额度不足。提供方报告的重置时间为 ${new Date(h.clock + 60_000).toISOString()}，届时可重新触发。`
      : credentialDeniedNoteText();
    expect(result.noteText).toBe(noteText);
    expect(h.notes).toEqual([{ taskId: result.blockedTaskId, body: noteText }]);
    expect(task?.errorMessage).toBe(noteText);

    // Nothing that names a person, a credential, or a specific reason may
    // reach GitLab or errorMessage — those two strings are surfaced verbatim
    // by several unrelated paths.
    for (const text of [noteText, task?.errorMessage ?? ""]) {
      expect(text).not.toContain("super-secret-label");
      expect(text).not.toContain("cred-");
      for (const candidate of DENIED_REASONS) {
        expect(text).not.toContain(candidate);
      }
    }

    // The task log is not exported to GitLab, so it is where the concrete
    // reason stays available to an operator.
    const logs = await h.store.getLogs(result.blockedTaskId!);
    expect(logs.some((entry) => entry.message.includes(reason))).toBe(true);

    const events = await h.auditEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "credential_denied", taskId: result.blockedTaskId });
    expect(JSON.parse(events[0]!.result)).toMatchObject({
      reason,
      requestedAgent: "claude",
      via: "pre-resolve",
    });
  });

  it("admits on a retryable access_check_unavailable so the worker gate decides", async () => {
    // Regression: a cold resolver cache right after a restart turned a slow
    // GitLab members API into a permanent BLOCKED record and a "no credential
    // bound" note on a project that had a working binding.
    const h = new Harness();
    await deniedCase("access_check_unavailable").setup(h);
    const result = admitted(await h.gate().preflight(h.intent()));
    expect(result.payload.providerPreResolved?.denied).toEqual({
      reason: "access_check_unavailable",
      retryable: true,
    });
    expect(h.tryCreateTask).not.toHaveBeenCalled();
    expect(h.notes).toHaveLength(0);
    expect(await h.auditEvents()).toHaveLength(0);
    expect(h.logs.some((entry) => entry.level === "warn")).toBe(true);
  });

  it("never rewrites a task it did not create", async () => {
    const h = new Harness();
    const other = await h.store.tryCreateTask({
      trigger: "SLASH_REVIEW",
      project: PROJECT,
      mergeRequest: MERGE_REQUEST,
      agent: "claude",
      payload: {},
    });
    await h.store.updateTask(other.task.id, { status: "RUNNING" });
    const before = await h.store.getTask(other.task.id);

    // tryCreateTask hands back an existing task on both dedupe and the
    // cross-key merge-request exclusivity conflict; that second one can be a
    // real RUNNING task whose result would be lost if the gate finalized it.
    h.tryCreateTask.mockResolvedValueOnce({ task: before!, created: false, conflict: true });
    h.updateTask.mockClear();

    const result = denied(await h.gate().preflight(h.intent()));
    expect(result.blockedTaskId).toBeUndefined();
    expect(h.updateTask).not.toHaveBeenCalled();
    expect(h.notes).toHaveLength(0);
    expect(await h.store.getTask(other.task.id)).toEqual(before);

    // The delivery is still audited, pinned to the task that carried it.
    const events = await h.auditEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.taskId).toBe(other.task.id);
  });

  it("uses a stable dedupeSuffix so repeat deliveries collide instead of multiplying", async () => {
    const h = new Harness();
    const first = denied(await h.gate().preflight(h.intent()));
    const suffixes = h.tryCreateTask.mock.calls.map((call) => call[0].dedupeSuffix);
    expect(suffixes[0]).toBe("credential-denied:claude:sha-1");
    expect(suffixes[0]).not.toMatch(/\d{10,}/);
    expect(first.blockedTaskId).toBeDefined();
    expect(h.notes).toHaveLength(1);
  });

  it("throttles record tasks and notes per (project, target, agent)", async () => {
    // The issue chain has no headSha, so the stable dedupeSuffix collapses to
    // `credential-denied:claude:-` and cannot separate deliveries on its own;
    // the throttle window is what stops one unbound project from minting a
    // BLOCKED task and a discussion per webhook.
    const h = new Harness();
    const gate = h.gate();
    const intent = h.intent({
      issue: { iid: 3, title: "i", webUrl: "u" },
      mergeRequest: undefined,
      headSha: undefined,
    });

    const first = denied(await gate.preflight(intent));
    expect(first.blockedTaskId).toBeDefined();
    expect(h.notes).toHaveLength(1);
    expect(h.tryCreateTask).toHaveBeenCalledTimes(1);

    // Past the memo TTL, so this is a real re-resolution, yet still inside the
    // throttle window: the store is not even asked to create a record.
    h.advance(PREFLIGHT_MEMO_TTL_MS + 1);
    denied(await gate.preflight(intent));
    expect(h.notes).toHaveLength(1);
    expect(h.tryCreateTask).toHaveBeenCalledTimes(1);

    // Past the throttle window the gate tries again, but the record it created
    // the first time is terminal AND still carries the same dedupeKey, so the
    // store hands it back rather than minting a second one. The throttle is
    // the cheap first line; this dedupe is the durable one that survives a
    // process restart (which empties the in-memory throttle map).
    h.advance(DENIED_RECORD_THROTTLE_MS);
    denied(await gate.preflight(intent));
    expect(h.tryCreateTask).toHaveBeenCalledTimes(2);
    expect(h.notes).toHaveLength(1);
    const blocked = (await h.store.listTasks())
      .filter((task) => task.status === "BLOCKED_CREDENTIAL_SCOPE");
    expect(blocked).toHaveLength(1);

    // Every delivery is still audited, so enforce observability does not
    // degrade with the note suppression.
    expect(await h.auditEvents()).toHaveLength(3);
  });

  it("hands a failed note to the terminal-note recovery path instead of swallowing it", async () => {
    for (const broken of [{ noteError: true }, { noReporter: true }]) {
      const h = new Harness();
      if (broken.noteError) h.noteError = () => new Error("gitlab 502");
      const gate = broken.noReporter
        ? h.gate({ statusReporter: undefined })
        : h.gate();

      const result = denied(await gate.preflight(h.intent()));
      const task = await h.store.getTask(result.blockedTaskId!);
      expect(task?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
      // Leaving reportStatus unset is what makes the reconciliation sweep pick
      // this up; label and assigned-review paths have no command reply, so a
      // lost note would otherwise be completely invisible to the user.
      expect(task?.reportStatus).toBeUndefined();
      expect(task?.statusNoteState).toBe("CREATING");
      expect(needsTerminalStatusNoteRecovery(task!)).toBe(true);
    }
  });

  it("marks the note reported when it was written, so recovery does not re-run", async () => {
    const h = new Harness();
    const result = denied(await h.gate().preflight(h.intent()));
    const task = await h.store.getTask(result.blockedTaskId!);
    expect(task?.reportStatus).toBe("SUPPRESSED");
    expect(needsTerminalStatusNoteRecovery(task!)).toBe(false);
  });

  it("never leaves the record task in PENDING, where the reclaim sweep would enqueue it", async () => {
    // `listRecoverableProcessTasks` returns EVERY pending task unconditionally
    // and the 60s reclaim sweep enqueues all of them. A record task that is
    // pending even briefly — or that gets stuck there because the follow-up
    // status write failed — would therefore be run by the worker on a payload
    // with no webhook body, which is precisely the launch this gate refused.
    const h = new Harness();
    // Anything the gate does after creating the row must be unable to strand
    // it: make every post-creation write fail.
    h.updateTask.mockRejectedValue(new Error("db unavailable"));
    h.noteError = () => new Error("gitlab 502");

    const result = denied(await h.gate().preflight(h.intent()));
    const task = await h.store.getTask(result.blockedTaskId!);
    expect(task?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(task?.completedAt).toBeDefined();
    expect(await h.store.listRecoverableProcessTasks(new Date(h.clock).toISOString())).toEqual([]);
  });

  it("audits the trigger actor so an operator knows who to bind a credential for", async () => {
    const h = new Harness();
    await h.gate().preflight(h.intent());
    const events = await h.auditEvents();
    expect(events[0]?.actor).toEqual({ gitlabUserId: 7, username: "alice" });
  });
});

describe("timeouts and thrown errors never block at preflight", () => {
  // A hang is reported as a retryable `access_check_unavailable` (recorded in
  // the payload); a thrown error is admitted with no verdict at all. Neither is
  // a reason to refuse: the worker gate re-resolves and is the enforcement point.
  it("admits in enforce when the resolution hangs past the timeout, recording the retryable denial", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    h.hangMemberLookup = true;
    const result = admitted(await h.gate({ timeoutMs: 20 }).preflight(h.intent()));
    expect(result.payload.providerPreResolved?.denied).toEqual({
      reason: "access_check_unavailable",
      retryable: true,
    });
    expect(h.tryCreateTask).not.toHaveBeenCalled();
    expect(h.notes).toHaveLength(0);
  });

  it("admits in enforce when the store throws outright", async () => {
    const h = new Harness();
    h.listCredentialBindingsForTargets.mockRejectedValueOnce(new Error("database gone"));
    const result = admitted(await h.gate().preflight(h.intent()));
    expect(result.payload).toEqual({});
    expect(h.logs.some((entry) => entry.level === "warn")).toBe(true);
    expect(h.tryCreateTask).not.toHaveBeenCalled();
  });

  it("keeps the default timeout at five seconds", () => {
    expect(PRE_RESOLVE_TIMEOUT_MS).toBe(5_000);
  });

  it("loses only the display fields when just the preference lookup throws", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    h.listRunPreferences.mockRejectedValueOnce(new Error("preferences unavailable"));
    const result = admitted(await h.gate().preflight(h.intent()));
    // The credential verdict still stands: the preference layer contributes
    // display data only.
    expect(result.payload.providerPreResolved?.credentialId).toBeDefined();
    expect(result.payload.providerPreResolved?.model).toBeUndefined();
    expect(result.payload.providerPreResolved?.effort).toBeUndefined();
  });

  it("does not hang the webhook when only the preference lookup never settles", async () => {
    // The preference query shares a connection pool with the credential query,
    // so a pool that HANGS rather than throws leaves it pending forever.
    // `.catch()` does nothing for a pending promise, so without its own timer
    // the preflight would never return and would pin the Fastify handler —
    // the exact failure the credential timeout exists to prevent.
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    h.listRunPreferences.mockImplementationOnce(() => new Promise<never>(() => {}));

    const result = admitted(await h.gate({ timeoutMs: 20 }).preflight(h.intent()));
    expect(result.payload.providerPreResolved?.credentialId).toBeDefined();
    expect(result.payload.providerPreResolved?.model).toBeUndefined();
  });
});

describe("agent and actor handling", () => {
  it("resolves for the agent that will actually run, recording any preference disagreement", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "codex" });

    // lockAgent keeps enforce on the parallel (non-obeying) path that records the mismatch.
    const result = admitted(await h.gate().preflight(h.intent({ agent: "claude", lockAgent: true })));
    expect(result.payload.providerPreResolved?.agent).toBe("claude");
    expect(result.payload.providerPreResolved?.preferenceAgentMismatch).toBe("codex");
    expect(h.logs.some((entry) => entry.level === "warn")).toBe(true);
    // The credential that won is a claude credential, not a codex one: the
    // preference row is recorded, never obeyed.
    expect(result.payload.providerPreResolved?.credentialId).toBeDefined();
  });

  it("falls back to the system layer alone when there is no trigger actor", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    // Only a project binding exists, so enforce denies; the call is still the proof.
    await h.gate().preflight(h.intent({ triggerActor: undefined, lockAgent: true }));
    const targets = h.listCredentialBindingsForTargets.mock.calls[0]?.[0] ?? [];
    expect(targets).toEqual([{ targetKind: "system" }]);
  });
});

describe("preflight memoization", () => {
  it("reuses the verdict inside the TTL and re-resolves after it", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    const gate = h.gate();

    for (let i = 0; i < 3; i += 1) admitted(await gate.preflight(h.intent({ lockAgent: true })));
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(1);
    expect(h.listRunPreferences).toHaveBeenCalledTimes(1);

    h.advance(PREFLIGHT_MEMO_TTL_MS + 1);
    admitted(await gate.preflight(h.intent({ lockAgent: true })));
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(2);
    expect(h.listRunPreferences).toHaveBeenCalledTimes(2);
  });

  it("keys the memo on the explicit credential so a different one re-resolves", async () => {
    const h = new Harness();
    const gate = h.gate();
    // Both explicit ids are unknown, so enforce denies; only the lookup count matters here.
    await gate.preflight(h.intent({ explicit: { credentialId: "c1" }, lockAgent: true }));
    await gate.preflight(h.intent({ explicit: { credentialId: "c2" }, lockAgent: true }));
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(2);
  });
});

describe("enforce obeys the preference agent", () => {
  it("admits with the preference agent and resolves the credential for it", async () => {
    const h = new Harness();
    // Only a CLAUDE credential is bound: had the resolver been handed the
    // site default (codex), this launch would deny with no_binding. Admitting
    // with THIS credential id is the proof the resolver ran for claude.
    const credentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference(
      { scopeKind: "project", scopeRef: "9" },
      { defaultAgent: "claude", perAgent: { claude: { model: "m-claude" } } },
    );

    const result = admitted(await h.gate().preflight(h.intent({ agent: "codex" })));
    const snapshot = result.payload.providerPreResolved;
    expect(snapshot?.agent).toBe("claude");
    expect(snapshot?.credentialId).toBe(credentialId);
    // Model follows the obeyed agent, since the resolver keys perAgent by it.
    expect(snapshot?.model).toBe("m-claude");
    // Obeyed, not recorded: the disagreement field is absent entirely.
    expect(snapshot).not.toHaveProperty("preferenceAgentMismatch");
    expect(h.tryCreateTask).not.toHaveBeenCalled();
  });

  it("denies with the effective agent in the record, dedupe key, log and audit", async () => {
    const h = new Harness();
    // Nothing is bound at all: whichever agent the preference names has no
    // credential, so the obeyed launch denies.
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });

    const result = denied(await h.gate().preflight(h.intent({ agent: "codex" })));

    const task = await h.store.getTask(result.blockedTaskId!);
    expect(task?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(task?.agent).toBe("claude");
    expect(providerPreResolvedFromTask(task!)?.agent).toBe("claude");
    const suffixes = h.tryCreateTask.mock.calls.map((call) => call[0].dedupeSuffix);
    expect(suffixes[0]).toBe("credential-denied:claude:sha-1");

    // The task log is the one operator-facing place that names the agent that
    // came up short; under obey it can differ from every console default.
    const logs = await h.store.getLogs(result.blockedTaskId!);
    expect(logs.some((entry) => entry.message.includes("agent=claude"))).toBe(true);

    const events = await h.auditEvents();
    expect(JSON.parse(events[0]!.result)).toMatchObject({ requestedAgent: "claude" });
  });

  it("throttles per the effective agent, so a different preferred agent gets its own record", async () => {
    const h = new Harness();
    const gate = h.gate();
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const intent = h.intent({ agent: "codex" });

    denied(await gate.preflight(intent));
    expect(h.tryCreateTask).toHaveBeenCalledTimes(1);

    // Past the memo TTL but inside the throttle window: the same effective
    // agent (claude) is throttled out of a second record.
    h.advance(PREFLIGHT_MEMO_TTL_MS + 1);
    denied(await gate.preflight(intent));
    expect(h.tryCreateTask).toHaveBeenCalledTimes(1);

    // A different preferred agent is a different throttle key, so the window
    // does not swallow it — and the record it mints names that agent. Had the
    // key stayed on intent.agent (codex), this delivery would have been
    // throttled too.
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "opencode" });
    h.advance(PREFLIGHT_MEMO_TTL_MS + 1);
    denied(await gate.preflight(intent));
    expect(h.tryCreateTask).toHaveBeenCalledTimes(2);
    expect(h.tryCreateTask.mock.calls[1]?.[0].agent).toBe("opencode");
    expect(h.tryCreateTask.mock.calls[1]?.[0].dedupeSuffix).toBe("credential-denied:opencode:sha-1");
  });

  it("does not obey when the trigger named an agent explicitly", async () => {
    const h = new Harness();
    // A claude credential exists and the preference row says claude; obeying
    // would admit. The explicit codex must win instead, so the launch denies
    // on codex exactly as it did before obey existed.
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });

    const result = denied(await h.gate().preflight(
      h.intent({ agent: "codex", explicit: { agent: "codex" } }),
    ));
    const task = await h.store.getTask(result.blockedTaskId!);
    expect(task?.agent).toBe("codex");
    const suffixes = h.tryCreateTask.mock.calls.map((call) => call[0].dedupeSuffix);
    expect(suffixes[0]).toBe("credential-denied:codex:sha-1");
    const events = await h.auditEvents();
    expect(JSON.parse(events[0]!.result)).toMatchObject({ requestedAgent: "codex" });
  });

  it("does not obey when the site locked the agent", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });

    const result = denied(await h.gate().preflight(
      h.intent({ agent: "codex", lockAgent: true }),
    ));
    const task = await h.store.getTask(result.blockedTaskId!);
    expect(task?.agent).toBe("codex");
    // The parallel path still records the disagreement it was told not to act
    // on — lockAgent skips obeying, not the mismatch bookkeeping.
    expect(providerPreResolvedFromTask(task!)?.preferenceAgentMismatch).toBe("claude");
    const suffixes = h.tryCreateTask.mock.calls.map((call) => call[0].dedupeSuffix);
    expect(suffixes[0]).toBe("credential-denied:codex:sha-1");
  });

  it("falls back to the launch agent and admits when the preference lookup throws", async () => {
    const h = new Harness();
    // The preference layer would say codex, but it throws; the launch agent
    // (claude) has a credential, so the fail-open fallback admits.
    const credentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "codex" });
    h.listRunPreferences.mockRejectedValueOnce(new Error("preferences unavailable"));

    const result = admitted(await h.gate().preflight(h.intent()));
    expect(result.payload.providerPreResolved?.agent).toBe("claude");
    expect(result.payload.providerPreResolved?.credentialId).toBe(credentialId);
    expect(result.payload.providerPreResolved).not.toHaveProperty("preferenceAgentMismatch");
    expect(h.logs.some((entry) => entry.level === "warn" && entry.message.includes("run preference resolution failed")))
      .toBe(true);
    expect(h.tryCreateTask).not.toHaveBeenCalled();
  });

  it("falls back to the launch agent and admits when the preference lookup hangs", async () => {
    const h = new Harness();
    const credentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "codex" });
    h.listRunPreferences.mockImplementationOnce(() => new Promise<never>(() => {}));

    const result = admitted(await h.gate({ timeoutMs: 20 }).preflight(h.intent()));
    expect(result.payload.providerPreResolved?.agent).toBe("claude");
    expect(result.payload.providerPreResolved?.credentialId).toBe(credentialId);
    expect(h.logs.some((entry) => entry.level === "warn" && entry.message.includes("run preference resolution timed out")))
      .toBe(true);
    expect(h.tryCreateTask).not.toHaveBeenCalled();
  });

  it("memoizes the obeyed verdict under the original intent key", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const gate = h.gate();
    const intent = h.intent({ agent: "codex" });

    const first = admitted(await gate.preflight(intent));
    const second = admitted(await gate.preflight(intent));
    expect(second.payload.providerPreResolved?.agent).toBe("claude");
    // One resolution per TTL window, even though the obeyed agent differs
    // from the intent.agent the memo key is named after.
    expect(h.listRunPreferences).toHaveBeenCalledTimes(1);
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(1);
    expect(first.payload.providerPreResolved?.resolvedAt)
      .toBe(second.payload.providerPreResolved?.resolvedAt);
  });

  it.each([false, true])("isolates explicit agent memo entries (explicit first: %s)", async (explicitFirst) => {
    const h = new Harness();
    const claudeCredentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    const codexCredentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" }, { agent: "codex" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const gate = h.gate();
    const implicit = h.intent({ agent: "codex" });
    const explicit = h.intent({ agent: "codex", explicit: { agent: "codex" } });
    const requests = [
      { intent: implicit, agent: "claude", credentialId: claudeCredentialId },
      { intent: explicit, agent: "codex", credentialId: codexCredentialId },
    ];
    if (explicitFirst) requests.reverse();

    for (const { intent, agent, credentialId } of requests) {
      const result = admitted(await gate.preflight(intent));
      expect(result.payload.providerPreResolved).toMatchObject({ agent, credentialId });
      expect(result.payload.providerPreResolved?.denied).toBeUndefined();
    }
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(2);
    const preferenceReads = h.listRunPreferences.mock.calls.length;
    for (const { intent, agent, credentialId } of requests) {
      expect(admitted(await gate.preflight(intent)).payload.providerPreResolved)
        .toMatchObject({ agent, credentialId });
    }
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(2);
    expect(h.listRunPreferences).toHaveBeenCalledTimes(preferenceReads);
  });

  it("a locked intent cannot consume a neighbouring obey verdict from the memo", async () => {
    const h = new Harness();
    const claudeCredentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    const codexCredentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" }, { agent: "codex" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const gate = h.gate();

    // The obey launch caches its claude verdict under (…|codex|…|open).
    const obeyed = admitted(await gate.preflight(h.intent({ agent: "codex" })));
    expect(obeyed.payload.providerPreResolved?.agent).toBe("claude");
    expect(obeyed.payload.providerPreResolved?.credentialId).toBe(claudeCredentialId);

    // Same intent shape but locked, well inside the TTL: it must re-resolve
    // for codex, not inherit the claude verdict above — a leaked verdict would
    // hand a locked ask/rerun/chain site the wrong agent's pre-resolution.
    const locked = admitted(await gate.preflight(h.intent({ agent: "codex", lockAgent: true })));
    expect(locked.payload.providerPreResolved?.agent).toBe("codex");
    expect(locked.payload.providerPreResolved?.credentialId).toBe(codexCredentialId);
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(2);
  });

  it("a locked verdict cannot pollute a later obey intent", async () => {
    const h = new Harness();
    const claudeCredentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" });
    const codexCredentialId = await h.bindCredential({ targetKind: "project", targetRef: "9" }, { agent: "codex" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const gate = h.gate();

    // Locked first: its codex verdict caches under (…|codex|…|locked).
    const locked = admitted(await gate.preflight(h.intent({ agent: "codex", lockAgent: true })));
    expect(locked.payload.providerPreResolved?.agent).toBe("codex");
    expect(locked.payload.providerPreResolved?.credentialId).toBe(codexCredentialId);

    // The obey launch — same fields, no lock — must not inherit that verdict:
    // it re-resolves and obeys to claude instead of being denied codex's fate.
    const obeyed = admitted(await gate.preflight(h.intent({ agent: "codex" })));
    expect(obeyed.payload.providerPreResolved?.agent).toBe("claude");
    expect(obeyed.payload.providerPreResolved?.credentialId).toBe(claudeCredentialId);
    expect(h.listCredentialBindingsForTargets).toHaveBeenCalledTimes(2);
  });

  it("admits on the obey branch's credential stage when it hangs, keeping the obeyed agent", async () => {
    const h = new Harness();
    await h.bindCredential({ targetKind: "project", targetRef: "9" });
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    h.hangMemberLookup = true;

    const result = admitted(await h.gate({ timeoutMs: 20 }).preflight(h.intent({ agent: "codex" })));

    // The launch site reads the agent off this snapshot, so the retryable
    // denial must still name the OBEYED agent, not the codex default.
    expect(result.payload.providerPreResolved).toMatchObject({
      agent: "claude",
      denied: { reason: "access_check_unavailable", retryable: true },
    });
    expect(h.tryCreateTask).not.toHaveBeenCalled();
  });
});

describe("resolvePreferredAgent", () => {
  it("returns the preference agent in enforce when it differs from the launch agent", async () => {
    const h = new Harness();
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    await expect(h.gate().resolvePreferredAgent(h.intent({ agent: "codex" }))).resolves.toBe("claude");
  });

  it("returns undefined when the preference equals the launch agent", async () => {
    const h = new Harness();
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    await expect(h.gate().resolvePreferredAgent(h.intent({ agent: "claude" }))).resolves.toBeUndefined();
  });

  it("returns undefined for an explicit agent or a locked agent without running the lookup", async () => {
    const h = new Harness();
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const gate = h.gate();
    await expect(gate.resolvePreferredAgent(h.intent({ agent: "codex", explicit: { agent: "codex" } })))
      .resolves.toBeUndefined();
    await expect(gate.resolvePreferredAgent(h.intent({ agent: "codex", lockAgent: true })))
      .resolves.toBeUndefined();
    expect(h.listRunPreferences).not.toHaveBeenCalled();
  });

  it("returns undefined when the lookup throws or times out", async () => {
    const h = new Harness();
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    h.listRunPreferences.mockRejectedValueOnce(new Error("preferences unavailable"));
    await expect(h.gate().resolvePreferredAgent(h.intent({ agent: "codex" }))).resolves.toBeUndefined();

    h.listRunPreferences.mockImplementationOnce(() => new Promise<never>(() => {}));
    await expect(h.gate({ timeoutMs: 20 }).resolvePreferredAgent(h.intent({ agent: "codex" })))
      .resolves.toBeUndefined();
  });

  it("is not memoized: every call runs the lookup", async () => {
    const h = new Harness();
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "9" }, { defaultAgent: "claude" });
    const gate = h.gate();
    await gate.resolvePreferredAgent(h.intent({ agent: "codex" }));
    await gate.resolvePreferredAgent(h.intent({ agent: "codex" }));
    expect(h.listRunPreferences).toHaveBeenCalledTimes(2);
  });
});
