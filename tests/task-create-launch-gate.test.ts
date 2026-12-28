import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createServerApp as createServerAppBase } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { createAddonRunnerSupport } from "../apps/server/src/launch-runner-support.ts";
import { createTaskLaunchGate, type LaunchIntent, type PreflightResult, type TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import { rerunTask } from "../apps/server/src/http/task-rerun.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { ENFORCE_FIXTURE_OWNER, enforceCredentialId, enforceGitLabStub, seedSystemCredentials } from "./helpers/enforce-fixture.ts";
import type { AgentName, GitLabWebhookPayload } from "../packages/shared/src/index.ts";

/**
 * Site-level coverage for #82 P2-2: the gate itself is unit-tested in
 * tests/task-launch-request.test.ts, so everything here is about what the
 * CALLER does with the verdict — what it replies, what it enqueues, and what
 * side effects it must not leave behind.
 */

// The former http/helpers.ts was split into these domain files (consolidation-plan-2026-11 §5
// 1.1); the assertions cover the webhook task-creation code wherever it lives.
const HELPERS_SOURCE = ["task-enqueue.ts", "plan-archive.ts", "merge-request-review.ts", "merge-request-auto-fix.ts", "plan-chain.ts", "issue-plan.ts", "merge-request-plan.ts"]
  .map((file) => readFileSync(new URL(`../apps/server/src/http/${file}`, import.meta.url), "utf8"))
  .join("\n");
// The webhook route (with its slash/session/ask preflight) moved out of app.ts
// into http/gitlab-webhook.ts (consolidation-plan-2026-11 §5 1.1).
const APP_SOURCE = readFileSync(new URL("../apps/server/src/http/gitlab-webhook.ts", import.meta.url), "utf8");
const TASK_RERUN_SOURCE = readFileSync(new URL("../apps/server/src/http/task-rerun.ts", import.meta.url), "utf8");

interface Harness {
  store: InMemoryStore;
  queue: TaskQueueAdapter;
  gitlabClient: {
    getMergeRequest: ReturnType<typeof vi.fn>;
    createMergeRequestNote: ReturnType<typeof vi.fn>;
    createIssueNote: ReturnType<typeof vi.fn>;
    getProjectMemberAccessLevel: ReturnType<typeof vi.fn>;
  };
  launchGate: TaskLaunchGate;
}

function createHarness(): Harness {
  const store = new InMemoryStore();
  const gitlabClient = {
    getMergeRequest: vi.fn(async () => ({})),
    createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    createIssueNote: vi.fn(async () => ({ id: 999 })),
    getProjectMemberAccessLevel: vi.fn(async () => 30),
  };
  const launchGate = createTaskLaunchGate({
    config: {},
    store,
    // No bindings by default, so a resolution denies with `no_binding` — the
    // shape an unconfigured project has on day one of the rollout. Cases that
    // need an admitted launch (the rerun group) seed their own credentials.
    gitlab: {
      getUser: async (id: number) => ({ id, username: "alice", state: "active" }),
      getProjectMemberAll: async () => ({ access_level: 40 }),
      getGroupMemberAll: async () => ({ access_level: 40 }),
    },
    cache: createCredentialResolverCache(),
    // Deliberately absent: the denial path must not depend on a reporter being
    // wired, and leaving it out also proves the record task still reaches its
    // terminal state when no note can be written.
    memoTtlMs: 0,
  });
  return { store, queue: createQueue(), gitlabClient, launchGate };
}

async function createApp(h: Harness, configPatch: Partial<AppConfig> = {}) {
  return await createServerAppBase({
    config: { ...createConfig(), ...configPatch },
    store: h.store,
    queue: h.queue,
    gitlabClient: h.gitlabClient,
    runner: stubRunner(),
    launchGate: h.launchGate,
  });
}

describe("createServerApp launch gate wiring", () => {
  // `preflightLaunch(undefined, ...)` admits unconditionally, so an assembly
  // path that forgets the gate silently turns an enforce deployment into
  // one that intercepts nothing. index.ts cannot catch that — only the place
  // that consumes the dependency can.
  it("refuses to start without a gate", async () => {
    await expect(createServerAppBase({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: stubRunner(),
    })).rejects.toThrow(/requires a credential launch gate/);
  });

});

describe("enforce mode rejects at the creation site", () => {
  it("rejects an unsupported preferred assignment before reservation and an explicit addon before credential lookup", async () => {
    const h = createHarness();
    const agent = "addon-ink";
    const config: AppConfig = { ...createConfig(), codingAgentAddons: [{
      id: agent, displayName: "Ink", image: "example.org/ink@sha256:" + "a".repeat(64), login: ["json"], operations: ["session"],
    }] };
    h.launchGate = createTaskLaunchGate({ config, store: h.store, gitlab: enforceGitLabStub(),
      cache: createCredentialResolverCache(), runnerSupport: createAddonRunnerSupport(config) });
    const app = await createApp(h, config);
    try {
      const reserve = vi.spyOn(h.store, "reserveMergeRequestReviewTask");
      const credentials = vi.spyOn(h.store, "listCredentialBindingsForTargets");
      await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, { defaultAgent: agent });
      const send = async (payload: GitLabWebhookPayload) =>
        (await app.inject({ method: "POST", url: "/gitlab/webhook", payload })).json();
      const blocked = { status: "blocked", reason: "runner_environment_unsupported", message: expect.stringMatching(/addon-ink.*Docker.*评审/) };
      expect(await send(assignedMergeRequestPayload())).toMatchObject(blocked);
      await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, { defaultAgent: "codex" });
      expect(await send(reviewNotePayload("/review --agent addon-ink"))).toMatchObject(blocked);
      expect(h.gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringMatching(/addon-ink.*评审/) }));
      expect(reserve).not.toHaveBeenCalled();
      expect(credentials).not.toHaveBeenCalled();
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(await h.store.listTasks()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("releases the lifecycle slot when it cancels the reserved review", async () => {
    // Regression: the reserved review was cancelled by a plain status flip,
    // leaving the lifecycle's activeTaskId on a CANCELLED row. A console rerun
    // on the same merge request then finished its review and was marked
    // SUPERSEDED at finalize, with no follow-up task.
    const h = createHarness();
    const app = await createApp(h);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    expect(response.json()).toMatchObject({ status: "blocked", reason: "credential_scope_denied" });
    // Two rows share the trigger: the gate's BLOCKED record and the review the
    // reservation created before the preflight ran.
    const reserved = (await h.store.listTasks())
      .find((task) => task.trigger === "MR_ASSIGNED_REVIEW" && task.status !== "BLOCKED_CREDENTIAL_SCOPE");
    expect(reserved?.status).toBe("CANCELLED");
    expect(reserved?.errorMessage).toBe("Credential scope denied before launch");
    const lifecycle = await h.store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.activeTaskId).toBeUndefined();
    expect(lifecycle?.activeHeadSha).toBeUndefined();

    await app.close();
  });

  it("replies blocked for /review and never enqueues", async () => {
    const h = createHarness();
    const app = await createApp(h);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/review --scope full"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "blocked", reason: "credential_scope_denied" });
    expect(response.json<{ status: string }>().status).not.toBe("queued");
    expect(h.queue.enqueue).not.toHaveBeenCalled();

    // The only task in the store is the gate's own terminal record. A PENDING
    // task here would be picked up by the reclaim sweep and actually run.
    const tasks = await h.store.listTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(await h.store.listRecoverableProcessTasks(new Date().toISOString())).toEqual([]);

    await app.close();
  });

  it("leaves an issue plan artifact re-approvable after refusing /plan approve", async () => {
    const h = createHarness();
    const sourceTask = await h.store.createTask(issuePlanTaskInput());
    const artifact = await h.store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/source.md",
      sourceTokenHash: "hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/a/source.md",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: {},
    });
    const app = await createApp(h);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.json()).toMatchObject({ status: "blocked", reason: "credential_scope_denied" });
    expect(h.queue.enqueue).not.toHaveBeenCalled();
    // The whole reason the gate runs before `tryCreateTask`: a rejection must
    // leave no half-applied approval behind. If the artifact were APPROVED or
    // carried an implementationTaskId, the retry below would come back
    // `duplicate` and the user would be permanently stuck.
    await expect(h.store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
      approvalStatus: "PENDING",
    });
    expect((await h.store.getIssuePlanArtifact(artifact.id))?.implementationTaskId).toBeFalsy();
    // The GitLab reply names no reason code and no credential.
    const note = (h.gitlabClient.createIssueNote.mock.calls.at(-1)?.[0] as { body: string }).body;
    expect(note).toContain("no_credential_bound");
    expect(note).not.toContain("no_binding");

    // Same command again once a credential exists: the earlier refusal did not
    // consume the approval.
    await bindSystemCredential(h.store);
    const retry = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });
    expect(retry.json()).toMatchObject({ status: "queued" });
    await expect(h.store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
      approvalStatus: "APPROVED",
    });

    await app.close();
  });

  it("answers a console rerun with 409 blocked instead of queueing it", async () => {
    const h = createHarness();
    const sourceTask = await h.store.createTask(reviewTaskInput());
    const completed = await h.store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date().toISOString(),
    });

    const result = await rerunTask({
      moduleRerunnable: () => undefined,
      sourceTask: completed,
      config: createConfig(),
      store: h.store,
      queue: h.queue,
      launchGate: h.launchGate,
    });

    expect(result.statusCode).toBe(409);
    expect(result.body).toMatchObject({ status: "blocked", reason: "credential_scope_denied" });
    expect(h.queue.enqueue).not.toHaveBeenCalled();
  });
});

describe("enforce obeys the preference agent at the creation sites", () => {
  /**
   * A fake gate that simulates the real gate's obey semantics without a
   * store: it "obeys" the preference layer (answers claude) exactly when the
   * real gate would — enforce, no explicit agent, no lock — and otherwise
   * echoes the intent's agent. Recording the intents lets the tests assert
   * what each site handed the gate, not just what came back.
   */
  function obeyingGate(): { gate: TaskLaunchGate; preferred: LaunchIntent[]; preflighted: LaunchIntent[] } {
    const preferred: LaunchIntent[] = [];
    const preflighted: LaunchIntent[] = [];
    const resolvedAt = "2026-01-01T00:00:00.000Z";
    const gate: TaskLaunchGate = {
      resolvePreferredAgent: vi.fn(async (intent: LaunchIntent): Promise<AgentName | undefined> => {
        preferred.push(intent);
        return intent.explicit.agent === undefined && intent.lockAgent !== true ? "claude" : undefined;
      }),
      preflight: vi.fn(async (intent: LaunchIntent): Promise<PreflightResult> => {
        preflighted.push(intent);
        const agent = intent.explicit.agent === undefined && intent.lockAgent !== true
          ? "claude"
          : intent.agent;
        return { admit: true, payload: { providerPreResolved: { agent, resolvedAt } } };
      }),
    };
    return { gate, preferred, preflighted };
  }

  async function appWithGate(gate: TaskLaunchGate) {
    const store = new InMemoryStore();
    const app = await createServerAppBase({
      config: createConfig(),
      store,
      queue: createQueue(),
      gitlabClient: {
        getMergeRequest: vi.fn(async () => ({})),
        createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
        createIssueNote: vi.fn(async () => ({ id: 999 })),
        getProjectMemberAccessLevel: vi.fn(async () => 30),
      },
      runner: stubRunner(),
      launchGate: gate,
    });
    return { store, app };
  }

  it("reserves and creates the assigned review with the gate's preferred agent", async () => {
    const { gate, preferred, preflighted } = obeyingGate();
    const { store, app } = await appWithGate(gate);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    // The reservation-time lookup ran BEFORE the row existed, shaped like the
    // preflight that follows: same trigger, same empty explicit, same head.
    expect(preferred[0]).toMatchObject({
      agent: "codex",
      trigger: "MR_ASSIGNED_REVIEW",
      explicit: {},
      headSha: "sha-1",
    });
    // The follow-up preflight locked the agent the row was reserved with.
    expect(preflighted[0]?.lockAgent).toBe(true);
    expect(preflighted[0]?.agent).toBe("claude");

    const task = await store.getTask(body.taskId);
    expect(task?.agent).toBe("claude");
    expect((task?.payload as Record<string, unknown>)["providerPreResolved"])
      .toMatchObject({ agent: "claude" });

    await app.close();
  });

  it("creates a /fix plan task with the gate's obeyed agent", async () => {
    const { gate, preflighted } = obeyingGate();
    const { store, app } = await appWithGate(gate);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/fix 修一下失败的单测"),
    });

    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    // No explicit agent and no lock: the site handed the gate its default
    // (codex) and must create the task with the obeyed agent it got back.
    expect(preflighted[0]?.explicit.agent).toBeUndefined();
    expect(preflighted[0]?.lockAgent).toBeUndefined();
    const task = await store.getTask(body.taskId);
    expect(task?.trigger).toBe("MR_FIX_PLAN");
    expect(task?.agent).toBe("claude");

    await app.close();
  });

  // The slash / session / ask entries share one preflight in
  // http/gitlab-webhook.ts. Each hands the gate the deployment default (codex)
  // and must create its task with the agent the gate resolved (claude), not
  // the one it asked about; docs/design/debt-list.md D-11 (T3b).
  it.each([
    ["/review --scope full", "SLASH_REVIEW", "queued"],
    ["/ask 这个函数干嘛的", "SESSION_ASK", "queued"],
    // No resumable context on a fresh MR, so the open fails after the task
    // row exists; the row still records the agent it was created with.
    ["/session open", "SESSION_OPEN", "session_open_failed"],
  ] as const)("creates the %s task with the gate's resolved agent", async (note, trigger, status) => {
    const { gate, preflighted } = obeyingGate();
    const { store, app } = await appWithGate(gate);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload(note),
    });

    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe(status);
    expect(preflighted).toHaveLength(1);
    expect(preflighted[0]).toMatchObject({ agent: "codex", explicit: {} });
    // No live session behind this /ask, so its agent is a plain default and
    // stays obey-able.
    expect(preflighted[0]?.lockAgent).toBeUndefined();
    const task = await store.getTask(body.taskId);
    expect(task?.trigger).toBe(trigger);
    expect(task?.agent).toBe("claude");
    expect((task?.payload as Record<string, unknown>)["providerPreResolved"])
      .toMatchObject({ agent: "claude" });

    await app.close();
  });

  it.each([
    ["issue", "none", "project"],
    ["issue", "missing", "group"],
    ["mr", "none", "group"],
    ["mr", "missing", "project"],
    ["issue", "existing", "project"],
    ["mr", "existing", "group"],
  ] as const)("resolves %s revise with %s source task and %s preference", async (target, source, scopeKind) => {
    const h = createHarness();
    if (source !== "none") {
      const sourceTask = await h.store.createTask(target === "issue" ? issuePlanTaskInput() : reviewTaskInput({
        trigger: "MR_FIX_PLAN", headSha: "sha-from-payload", generation: 1,
      }));
      await h.store.updateTask(sourceTask.id, { status: "COMPLETED" });
      const artifact = {
        taskId: sourceTask.id,
        projectId: 123,
        planHash: "plan-sha",
        sourcePath: "/tmp/source.md",
        sourceTokenHash: "hash",
        publicSourceUrl: "https://ci-agent.example/web/plans/a/source.md",
        plannotatorUrl: "https://plannotator.example/a/plan",
        plannotatorJson: {},
      };
      if (target === "issue") {
        await h.store.createIssuePlanArtifact({ ...artifact, issueIid: 7 });
      } else {
        await h.store.createMergeRequestPlanArtifact({
          ...artifact, mergeRequestIid: 45, headSha: "sha-from-payload", generation: 1,
          sourceBranch: "feature", targetBranch: "main",
        });
      }
      if (source === "missing") {
        const getTask = h.store.getTask.bind(h.store);
        vi.spyOn(h.store, "getTask").mockImplementation(async (id) => id === sourceTask.id ? undefined : getTask(id));
      }
    }
    const expectedAgent = source === "existing" ? "codex" : "claude";
    await bindSystemCredential(h.store, expectedAgent);
    await h.store.upsertRunPreference({ scopeKind, scopeRef: scopeKind === "project" ? "123" : "group" }, { defaultAgent: "claude" });
    const app = await createApp(h);
    try {
      const response = await app.inject({
        method: "POST", url: "/gitlab/webhook",
        payload: (target === "issue" ? issuePlanNotePayload : reviewNotePayload)("/plan revise tighten rollout"),
      });
      expect(response.json()).toMatchObject({ status: "queued" });
      const task = await h.store.getTask(response.json<{ taskId: string }>().taskId);
      expect(task).toMatchObject({
        agent: expectedAgent,
        trigger: target === "issue" ? "ISSUE_PLAN_REVISED" : "MR_FIX_PLAN_REVISED",
        payload: { providerPreResolved: { agent: expectedAgent } },
      });
      expect((task?.payload as Record<string, unknown>)["providerRequest"]).toBeUndefined();
      expect(h.queue.enqueue).toHaveBeenCalledWith(task?.id);
    } finally {
      await app.close();
    }
  });

  it("keeps the plan-chain agent at /plan approve when a preference row names another agent", async () => {
    // D9: the chain agent (the plan task's) is a resolution, not an intent,
    // so approve LOCKS it. Real gate, real preference row: without the lock,
    // obey would flip the implementation to claude — which has no credential
    // here — and the approve would deny; with it, the codex chain resolves
    // its own credential and queues.
    const h = createHarness();
    const sourceTask = await h.store.createTask(issuePlanTaskInput());
    await h.store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/source.md",
      sourceTokenHash: "hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/a/source.md",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: {},
    });
    await bindSystemCredential(h.store);
    await h.store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, { defaultAgent: "claude" });
    const app = await createApp(h);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.json()).toMatchObject({ status: "queued" });
    const task = await h.store.getTask(response.json<{ taskId: string }>().taskId);
    expect(task?.agent).toBe("codex");
    const payload = (task?.payload ?? {}) as Record<string, unknown>;
    // The locked parallel path still records the disagreement it was told not
    // to act on — obey belongs to the chain's start, not its middle.
    expect(payload["providerPreResolved"]).toMatchObject({
      agent: "codex",
      preferenceAgentMismatch: "claude",
    });

    await app.close();
  });
});

describe("explicit intent recording", () => {
  it("records no providerRequest when nothing was explicit", async () => {
    // A label or assignment carries no user intent — only `config.defaultAgent`,
    // which is a resolution. Writing it would make a rerun months later pin an
    // agent the user never chose.
    const h = createHarness();
    // Seeded so enforce admits the launch and the payload can be inspected.
    await seedSystemCredentials(h.store, { agents: ["codex", "claude"] });
    const app = await createApp(h);

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    const payload = (await h.store.getTask(body.taskId))?.payload as Record<string, unknown>;
    expect("providerRequest" in payload).toBe(false);
    expect(payload["providerPreResolved"]).toBeDefined();

    await app.close();
  });
});

describe("rerun inherits explicit intent, not resolved defaults", () => {
  // Enforce, with a system credential for every agent these tasks name, so the
  // rerun is admitted and the intent it carries is what gets asserted.
  async function enforceHarness(): Promise<Harness> {
    const h = createHarness();
    await seedSystemCredentials(h.store, { agents: ["codex", "claude"] });
    return h;
  }

  it("falls back to config.defaultAgent when the source task has no agent", async () => {
    const h = await enforceHarness();
    const source = await h.store.createTask(reviewTaskInput());
    // The column is non-optional in the type but nullable in older rows.
    (source as { agent?: unknown }).agent = undefined;
    const completed = await h.store.updateTask(source.id, {
      status: "COMPLETED",
      completedAt: new Date().toISOString(),
    });

    const result = await rerunTask({
      moduleRerunnable: () => undefined,
      sourceTask: { ...completed, agent: undefined as never },
      config: createConfig(),
      store: h.store,
      queue: h.queue,
      launchGate: h.launchGate,
    });

    expect(result.statusCode).toBe(200);
    const task = await h.store.getTask(result.body["taskId"] as string);
    expect(task?.agent).toBe("codex");
  });

  it("lets a BLOCKED_CREDENTIAL_SCOPE task be rerun, carrying its explicit credential", async () => {
    // The status is terminal, which is what makes "run again" available at
    // all; the point of the rollout is that the user binds a credential and
    // retries, not that the task becomes unrecoverable.
    const h = await enforceHarness();
    // The explicitly requested credential exists and is bound system-wide.
    await h.store.createCredential({ id: "cred-1", agent: "claude", method: "oauth", label: "explicit",
      ownerGitlabUserId: ENFORCE_FIXTURE_OWNER.id, ownerUsername: ENFORCE_FIXTURE_OWNER.username, storageDir: "cred-1" });
    await h.store.createCredentialBinding({ credentialId: "cred-1", runnerAgent: "claude", targetKind: "system",
      boundByUserId: ENFORCE_FIXTURE_OWNER.id });
    const source = await h.store.createTask(reviewTaskInput({
      payload: { webhook: 1, providerRequest: { agent: "claude", credentialId: "cred-1" } },
      agent: "claude",
    }));
    const blocked = await h.store.updateTask(source.id, {
      status: "BLOCKED_CREDENTIAL_SCOPE",
      completedAt: new Date().toISOString(),
    });

    const result = await rerunTask({
      moduleRerunnable: () => undefined,
      sourceTask: blocked,
      config: createConfig(),
      store: h.store,
      queue: h.queue,
      launchGate: h.launchGate,
    });

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ status: "queued" });
    const payload = (await h.store.getTask(result.body["taskId"] as string))?.payload as Record<string, unknown>;
    expect(payload["providerRequest"]).toMatchObject({ agent: "claude", credentialId: "cred-1" });
  });

  it("strips a stale pre-resolution while keeping the explicit request", async () => {
    // `providerPreResolved` is a snapshot of a resolution that happened at the
    // source task's creation. Carrying it over would make the task detail view
    // show a credential attribution the new run may never use.
    const h = await enforceHarness();
    const source = await h.store.createTask(reviewTaskInput({
      // `explicitLaunchFromSourceTask` reads the agent from the task column,
      // not from the stale payload snapshot.
      agent: "claude",
      payload: {
        webhook: 1,
        providerRequest: { agent: "claude" },
        providerPreResolved: { agent: "claude", credentialId: "old", resolvedAt: "2020-01-01T00:00:00.000Z" },
      },
    }));
    const completed = await h.store.updateTask(source.id, {
      status: "COMPLETED",
      completedAt: new Date().toISOString(),
    });

    const result = await rerunTask({
      moduleRerunnable: () => undefined,
      sourceTask: completed,
      config: createConfig(),
      store: h.store,
      queue: h.queue,
      launchGate: h.launchGate,
    });

    const payload = (await h.store.getTask(result.body["taskId"] as string))?.payload as Record<string, unknown>;
    // Enforce's rerun preflight writes a fresh resolution; the stale snapshot must not survive.
    expect(payload["providerPreResolved"]).toMatchObject({ agent: "claude", credentialId: enforceCredentialId("claude") });
    expect((payload["providerPreResolved"] as { resolvedAt?: string }).resolvedAt).not.toBe("2020-01-01T00:00:00.000Z");
    expect(payload["providerRequest"]).toMatchObject({ agent: "claude" });
  });
});

// Text guards: every task-creating entry is checked per call site, and the
// behaviour cases above cover only some entries; rewrite once each entry has a
// behaviour harness (docs/development/testing.md "只能读文本的守护", group 3).
describe("creation-site source guards", () => {
  /**
   * `reserveMergeRequestReviewTask` is the one exemption: the store itself
   * decides `ignored(head_sha_already_reviewed)` / `pending_latest_head`, so a
   * preflight ahead of it would turn "already reviewed" into a user-visible
   * rejection plus a BLOCKED record for a task that was never going to exist.
   */
  const RESERVE_SITE_EXEMPTION = "reserveMergeRequestReviewTask";

  it("runs preflight before the first task creation in every queue* function", () => {
    const violations: string[] = [];
    for (const [name, body] of queueFunctionBodies(HELPERS_SOURCE)) {
      const createAt = body.search(/\btryCreateTask\(/);
      if (createAt === -1) continue;
      if (body.includes(RESERVE_SITE_EXEMPTION)) continue;
      const preflightAt = body.search(/\bpreflightLaunch\(/);
      if (preflightAt === -1 || preflightAt > createAt) {
        violations.push(name);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps enqueueWithQueuedStatusNote free of gate parameters", () => {
    // The gate used to live at the enqueue point; every blocker it produced
    // came from running after the side effects had been committed. Keeping
    // this signature limited to queue timing and note updates prevents that.
    expect(HELPERS_SOURCE).toMatch(
      /export async function enqueueWithQueuedStatusNote\([\s\S]{0,400}?options: \{ delayMs\?: number; updateExistingQueuedNote\?: boolean \} = \{\},?\s*\)/,
    );
  });

  it("passes a trigger actor at every command-triggered site", () => {
    // Without it the resolver runs `actorless`, which only considers the
    // system layer — a project-scoped credential would never be found and the
    // same person's `/fix` would behave differently from their `/fix --no-plan`.
    // Checked per CALL rather than per function: two of the three slash-command
    // preflights originally lived in one function alongside a third that did
    // pass the actor, so a function-level check saw nothing wrong.
    const violations: string[] = [];
    for (const [name, body] of queueFunctionBodies(HELPERS_SOURCE)) {
      if (!body.includes("SlashCommand")) continue;
      for (const call of preflightCalls(body)) {
        if (!call.includes("triggerActor")) violations.push(`${name}: ${call.slice(0, 60)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("persists the trigger actor on every command-triggered task row in helpers", () => {
    // The preflight only decides admission; the worker's credential gate
    // re-resolves from the stored row and runs `actorless` (system layer only)
    // when `triggerActor` is missing. A preflight that saw a group binding and
    // a row that forgot the actor is how `/plan revise` got admitted and then
    // blocked with no_binding.
    const violations: string[] = [];
    // Every exported helper, not just queue*/handle*: createMergeRequestPlan-
    // ImplementationTask reserves rows for /plan approve too.
    for (const [name, body] of queueFunctionBodies(HELPERS_SOURCE, () => true)) {
      // `input.command` rather than `SlashCommand`: the /plan handlers type it
      // as a plan command and would slip past the preflight check's filter.
      if (!body.includes("input.command")) continue;
      const creates = ["input.store.tryCreateTask", "input.store.tryCreatePlanRevisionTask"];
      for (const call of creates.flatMap(callee => preflightCalls(body, callee))) {
        // Both revision paths consume the same locally constructed typed input.
        const namedRevision = /^input\.store\.tryCreate(?:PlanRevision)?Task\(revisionTask[,)]/.test(call);
        const revisionInput = namedRevision && /const revisionTask = \{([\s\S]*?)\} satisfies PlanRevisionTaskInput;/.exec(body)?.[1];
        if (!call.includes("triggerActor") && !(revisionInput && /\btriggerActor:/.test(revisionInput))) {
          violations.push(`${name}: ${call.slice(0, 80)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("passes and persists the trigger actor on issue label/assignment automation and review follow-ups", () => {
    // Assigning the bot, adding the plan/implementation label, or replying in
    // the bot's review discussion is an explicit human trigger; the webhook
    // `user` is the actor. Running these actorless restricted them to system
    // bindings, so a group-bound credential lost to a system one.
    const bodies = new Map(queueFunctionBodies(HELPERS_SOURCE));
    for (const name of [
      "queueIssuePlanFromLabel",
      "queuePlannedIssueImplementationFromLabel",
      "queueMergeRequestReviewFollowup",
    ]) {
      const body = bodies.get(name) ?? "";
      const calls = [...preflightCalls(body), ...preflightCalls(body, "input.store.tryCreateTask")];
      expect(calls.length, name).toBe(2);
      for (const call of calls) expect(call, name).toContain("triggerActor");
    }
  });

  it("resolves the preferred agent before the review reservation and locks the follow-up preflight", () => {
    // queueAssignedMergeRequestReview reserves its store row before any
    // preflight, so the effective agent must be known BEFORE the reservation:
    // after it, the row's agent is already written. The preflight that follows
    // must then lock that agent — a preference flip between the two calls
    // would otherwise resolve a credential for a different CLI than the row
    // already carries.
    const body = queueFunctionBodies(HELPERS_SOURCE)
      .find(([name]) => name === "queueAssignedMergeRequestReview")?.[1] ?? "";
    const preferredAt = body.search(/\bresolvePreferredAgent\(/);
    const reserveAt = body.search(/\breserveMergeRequestReviewTask\(/);
    expect(preferredAt).toBeGreaterThan(-1);
    expect(preferredAt).toBeLessThan(reserveAt);
    const locked = preflightCalls(body).find((call) => call.includes("lockAgent: true"));
    expect(locked).toContain("reservedTask.agent ?? agent");
  });

  it("locks only the session-bound ask agent at the slash preflight", () => {
    // http/gitlab-webhook.ts has a single preflightLaunch site shared by slash/session/ask.
    // Only a LIVE session's askAgent may lock: the fallback askAgent is a
    // plain default and must stay obey-able like every other resolution.
    const locked = preflightCalls(APP_SOURCE).find((call) => call.includes("lockAgent"));
    expect(locked).toContain("askAgentFromSession");
    // That the created task uses the gate-resolved agent is covered by the
    // behaviour cases in "enforce obeys the preference agent at the creation
    // sites" (docs/design/debt-list.md D-11 T3b).
  });

  it("never re-resolves a rerun's agent from the preference layer", () => {
    // `explicit` pins the agent for well-formed source rows; the lock also
    // covers legacy rows with an empty agent column, where obey would
    // otherwise fire and switch the CLI a rerun is supposed to keep.
    const calls = preflightCalls(TASK_RERUN_SOURCE);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toContain("lockAgent: true");
    }
  });

  it("locks inherited plan agents while leaving new revision chains unlocked", () => {
    // D9: revisions lock only when the source plan task still exists.
    // Retry / approve / implementation keep their chain locks.
    // The chain's START (/fix plan creation) and the stand-alone rebase must
    // stay unlocked: that is where preferences are supposed to act. A lock
    // lost at a follow-up site would let a preference row flip the CLI
    // mid-chain; a lock gained at the start would silently disable obey.
    const violations: string[] = [];
    const bodies = new Map(queueFunctionBodies(HELPERS_SOURCE, () => true));
    for (const name of [
      "handleIssuePlanCommand",
      "handleMergeRequestPlanCommand",
      "createMergeRequestPlanImplementationTask",
    ]) {
      const calls = preflightCalls(bodies.get(name) ?? "");
      if (calls.length === 0) violations.push(`${name}: no preflight found (body split drifted?)`);
      for (const call of calls) {
        if (call.includes('trigger: "ISSUE_PLAN_REVISED"') || call.includes('trigger: "MR_FIX_PLAN_REVISED"')) {
          if (!call.includes("lockAgent: sourcePlanTask !== undefined")) violations.push(`${name}: revision must lock only an inherited agent`);
        } else if (!call.includes("lockAgent: true")) violations.push(`${name}: unlocked preflight`);
      }
    }
    for (const name of ["queueMergeRequestPlanFromSlashCommand", "queueCiRebaseFromSlashCommand"]) {
      for (const call of preflightCalls(bodies.get(name) ?? "")) {
        if (call.includes("lockAgent")) violations.push(`${name}: must stay unlocked (chain start / stand-alone)`);
      }
    }
    expect(violations).toEqual([]);
  });
});

/** Each `preflightLaunch(...)` argument list in `body`, brace-balanced. */
function preflightCalls(body: string, callee = "preflightLaunch"): string[] {
  const calls: string[] = [];
  const pattern = new RegExp(`\\b${callee.replaceAll(".", "\\.")}\\(`, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    let depth = 1;
    let index = match.index + match[0].length;
    while (index < body.length && depth > 0) {
      if (body[index] === "(") depth += 1;
      else if (body[index] === ")") depth -= 1;
      index += 1;
    }
    calls.push(body.slice(match.index, index));
  }
  return calls;
}

/** Rough function-body split; good enough for ordering assertions in one file. */
function queueFunctionBodies(
  source: string,
  nameFilter: (name: string) => boolean = (name) => /^(queue|handle)/.test(name),
): [string, string][] {
  // Split on EVERY exported function, not just the `queue*` ones: bounding a
  // body by the next `queue*` would silently glue an unrelated helper onto it
  // and make these assertions report the wrong function. The default filter
  // keeps the historical queue/handle-only view; pass `() => true` to reach
  // helpers named outside that pattern (e.g. createMergeRequestPlan…).
  const pattern = /export (?:async )?function (\w+)\(/g;
  const starts: [string, number][] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    starts.push([match[1]!, match.index]);
  }
  return starts
    .map(([name, start], index): [string, string] => [name, source.slice(start, starts[index + 1]?.[1] ?? source.length)])
    .filter(([name]) => nameFilter(name));
}

async function bindSystemCredential(store: InMemoryStore, agent: AgentName = "codex"): Promise<void> {
  const credential = await store.createCredential({
    agent,
    method: "apikey",
    label: "secret-label",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
  });
  await store.createCredentialBinding({
    credentialId: credential.id,
    targetKind: "project",
    targetRef: "123",
    boundByUserId: 1,
  });
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function stubRunner(): DockerAgentRunner {
  return {
    ensurePersistentContainer: vi.fn(),
    stopPersistentContainer: vi.fn(),
  } as unknown as DockerAgentRunner;
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "assignee",
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function reviewTaskInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
    mergeRequest: { iid: 45, title: "Add feature", sourceBranch: "feature", targetBranch: "main" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    ...patch,
  };
}

function issuePlanTaskInput(): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
    },
    agent: "codex",
    payload: { object_kind: "issue" },
  };
}

function reviewNotePayload(note: string): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 7, username: "alice" },
    project: { id: 123, path_with_namespace: "group/project" },
    object_attributes: { note },
    merge_request: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-from-payload" },
    },
  };
}

function issuePlanNotePayload(note: string): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 7, username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: { id: 456, note },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      web_url: "https://gitlab.example/group/project/-/issues/7",
    },
  };
}

function assignedMergeRequestPayload(): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      url: "https://gitlab.example/group/project/-/merge_requests/45",
      last_commit: { id: "sha-1" },
    },
    changes: { assignees: { current: [{ username: "labmate" }] } },
  };
}
