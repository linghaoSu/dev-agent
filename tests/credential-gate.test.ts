import { describe, expect, it, vi } from "vitest";

import {
  axRolloutCredentialWarning,
  blockedOutcomeFrom,
  createCopilotRouteProbe,
  credentialAuditToStoreInput,
  credentialScopeRetryCountOf,
  credentialUsedAuditRecord,
  explicitCredentialIdFromTask,
  hasMethod,
  runCredentialScopeGate,
  CREDENTIAL_SCOPE_RETRY_LIMIT,
  CREDENTIAL_SCOPE_RETRY_MS,
  type CopilotRouteProbe,
  type CredentialAttributionWithMethod,
  type CredentialScopeGateOutcome,
} from "../apps/server/src/credential-gate.ts";
import type { CredentialAttribution } from "../apps/server/src/credential-attribution.ts";
import { CopilotCredentialUnusableError, CopilotUnreachableError, ProviderAuthError } from "../apps/server/src/provider-auth.ts";
import { mergeProviderResolvedPayload } from "../apps/server/src/provider-config.ts";
import type {
  CredentialDeniedReason,
  CredentialResolution,
  CredentialResolutionOk,
} from "../apps/server/src/credential-resolver.ts";
import type { Task } from "../packages/shared/src/index.ts";

const PUBLIC_BASE_URL = "https://ci.example.com";

const NON_RETRYABLE_REASONS: CredentialDeniedReason[] = [
  "no_binding",
  "owner_inactive",
  "owner_lost_access",
  "owner_not_manager",
  "explicit_not_allowed",
];

const ALL_REASONS: CredentialDeniedReason[] = [...NON_RETRYABLE_REASONS, "access_check_unavailable"];

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    trigger: "MR_UPDATED_REVIEW",
    status: "PENDING",
    project: {
      id: 123,
      pathWithNamespace: "group/sub/project",
      webUrl: "https://gitlab.example/group/sub/project",
      defaultBranch: "main",
    },
    agent: "codex",
    dedupeKey: "dedupe",
    payload: {},
    createdAt: new Date().toISOString(),
    triggerActor: { gitlabUserId: 7, username: "alice" },
    ...overrides,
  };
}

function okResolution(overrides: Partial<CredentialResolutionOk> = {}): CredentialResolutionOk {
  return {
    ok: true,
    credentialId: "cred_1",
    bindingId: "bind_1",
    ownerGitlabUserId: 42,
    ownerUsername: "carol",
    label: "team-secret-label",
    method: "oauth",
    source: "project",
    exclusions: [],
    ...overrides,
  };
}

function deniedResolution(
  reason: CredentialDeniedReason,
  overrides: Partial<Extract<CredentialResolution, { ok: false }>> = {},
): CredentialResolution {
  return {
    ok: false,
    reason,
    retryable: reason === "access_check_unavailable",
    exclusions: [],
    ...overrides,
  };
}

async function runGate(input: {
  resolution?: CredentialResolution;
  task?: Task;
  retryCount?: number;
  resolve?: ReturnType<typeof vi.fn>;
  copilotRoute?: CopilotRouteProbe;
}): Promise<{ outcome: CredentialScopeGateOutcome; resolve: ReturnType<typeof vi.fn> }> {
  const resolve = input.resolve ?? vi.fn(async () => input.resolution ?? okResolution());
  const outcome = await runCredentialScopeGate({
    task: input.task ?? createTask(),
    publicBaseUrl: PUBLIC_BASE_URL,
    actorless: false,
    retryCount: input.retryCount ?? 0,
    resolve,
    ...(input.copilotRoute ? { copilotRoute: input.copilotRoute } : {}),
  });
  return { outcome, resolve };
}

describe("runCredentialScopeGate", () => {
  it("allows a successful resolution in enforce without a log line", async () => {
    // The attribution line is P1-8's job at stamp time; the gate must not
    // duplicate it or every launch would log the credential twice.
    const { outcome } = await runGate({ resolution: okResolution() });

    expect(outcome.kind).toBe("allowed");
    expect(outcome.halt).toBe(false);
    if (outcome.kind !== "allowed") throw new Error("expected allowed");
    expect(outcome).not.toHaveProperty("logLine");
    expect(outcome).not.toHaveProperty("audit");
  });

  it("projects the resolution into the P1-8 attribution shape", async () => {
    const resolution = okResolution({ source: "group", ownerUsername: "dave", credentialId: "cred_9" });
    const { outcome } = await runGate({ resolution });

    if (outcome.kind !== "allowed") throw new Error("expected allowed");
    expect(outcome.attribution).toEqual({
      credentialId: "cred_9",
      ownerUsername: "dave",
      label: "team-secret-label",
      source: "group",
    });
    expect(outcome.resolution).toBe(resolution);
  });

  it("passes the explicit credential id and project path through to the resolver", async () => {
    const task = createTask({ payload: { providerRequest: { credentialId: "cred_explicit" } } });
    const { resolve } = await runGate({ task });

    expect(resolve).toHaveBeenCalledWith({
      agent: "codex",
      projectId: 123,
      projectPath: "group/sub/project",
      explicitCredentialId: "cred_explicit",
      actorless: false,
    });
  });

  for (const reason of NON_RETRYABLE_REASONS) {
    it(`blocks ${reason} in enforce`, async () => {
      const blocked = (await runGate({ resolution: deniedResolution(reason) })).outcome;
      expect(blocked.kind).toBe("blocked");
      expect(blocked.halt).toBe(true);
      if (blocked.kind !== "blocked") throw new Error("expected blocked");
      expect(blocked.reason).toBe(reason);
      expect(blocked.audit.action).toBe("credential_denied");
    });
  }

  it("renders every denial as the same generic comment with a settings link", async () => {
    for (const reason of NON_RETRYABLE_REASONS) {
      const { outcome } = await runGate({
        resolution: deniedResolution(reason, {
          exclusions: [
            { bindingId: "bind_x", credentialId: "cred_secret", targetKind: "project", targetRef: "123", reason },
          ],
        }),
      });
      if (outcome.kind !== "blocked") throw new Error("expected blocked");
      expect(outcome.comment).toContain("未找到可用凭证");
      expect(outcome.comment).toContain(`${PUBLIC_BASE_URL}/settings`);
      // Everything that would leak who bound what stays out of the note.
      expect(outcome.comment).not.toContain(reason);
      expect(outcome.comment).not.toContain("cred_secret");
      expect(outcome.comment).not.toContain("team-secret-label");
    }
  });

  it("strips a trailing slash from publicBaseUrl in the settings link", async () => {
    const outcome = await runCredentialScopeGate({
      task: createTask(),
      publicBaseUrl: "https://ci.example.com/",
      actorless: false,
      retryCount: 0,
      resolve: async () => deniedResolution("no_binding"),
    });
    if (outcome.kind !== "blocked") throw new Error("expected blocked");
    expect(outcome.comment).toContain("https://ci.example.com/settings");
    expect(outcome.comment).not.toContain("https://ci.example.com//settings");
  });

  it("keeps every denial detail out of errorMessage", async () => {
    // errorMessage reaches the terminal status note and /api/tasks, whose
    // audience is wider than the task detail page.
    const { outcome } = await runGate({
      resolution: deniedResolution("owner_inactive", {
        exclusions: [
          {
            bindingId: "bind_x",
            credentialId: "cred_secret",
            targetKind: "project",
            targetRef: "123",
            reason: "owner_inactive",
          },
        ],
      }),
    });
    if (outcome.kind !== "blocked") throw new Error("expected blocked");
    for (const reason of ALL_REASONS) {
      expect(outcome.errorMessage).not.toContain(reason);
    }
    expect(outcome.errorMessage).not.toContain("carol");
    expect(outcome.errorMessage).not.toContain("cred_secret");
    expect(outcome.errorMessage).toContain("codex");
  });

  it("keeps the concrete reason in the log line", async () => {
    const { outcome } = await runGate({ resolution: deniedResolution("owner_lost_access") });
    if (outcome.kind !== "blocked") throw new Error("expected blocked");
    expect(outcome.logLine).toContain("owner_lost_access");
    expect(outcome.logLine).toContain("codex");
    expect(outcome.logLine).toContain("123");
  });

  it("retries access_check_unavailable in enforce until the limit", async () => {
    const { outcome } = await runGate({
      resolution: deniedResolution("access_check_unavailable"),
      retryCount: 0,
    });

    expect(outcome.kind).toBe("retry");
    expect(outcome.halt).toBe(true);
    if (outcome.kind !== "retry") throw new Error("expected retry");
    expect(outcome.delayMs).toBe(CREDENTIAL_SCOPE_RETRY_MS);
    expect(outcome.nextRetryCount).toBe(1);
  });

  it("blocks access_check_unavailable once the retry limit is reached", async () => {
    const { outcome } = await runGate({
      resolution: deniedResolution("access_check_unavailable"),
      retryCount: CREDENTIAL_SCOPE_RETRY_LIMIT,
    });

    expect(outcome.kind).toBe("blocked");
    expect(outcome.halt).toBe(true);
  });

  it("records the exclusions and the explicit credential id in the denial audit", async () => {
    const task = createTask({ payload: { providerRequest: { credentialId: "cred_explicit" } } });
    const { outcome } = await runGate({
      task,
      resolution: deniedResolution("explicit_not_allowed", {
        exclusions: [
          {
            bindingId: "bind_x",
            credentialId: "cred_secret",
            targetKind: "group",
            targetRef: "group",
            reason: "explicit_not_allowed",
          },
        ],
      }),
    });
    if (outcome.kind !== "blocked") throw new Error("expected blocked");
    expect(outcome.audit.credentialId).toBe("cred_explicit");
    const detail = JSON.parse(outcome.audit.result) as Record<string, unknown>;
    expect(detail).not.toHaveProperty("mode");
    expect(detail.reason).toBe("explicit_not_allowed");
    expect(detail.retryable).toBe(false);
    expect(detail.requestedAgent).toBe("codex");
    expect(detail.explicitCredentialId).toBe("cred_explicit");
    expect(detail.exclusions).toHaveLength(1);
  });

  it("omits credentialId from the denial audit when no credential was requested", async () => {
    const { outcome } = await runGate({ resolution: deniedResolution("no_binding") });
    if (outcome.kind !== "blocked") throw new Error("expected blocked");
    expect(outcome.audit.credentialId).toBeUndefined();
    expect(JSON.parse(outcome.audit.result)).not.toHaveProperty("explicitCredentialId");
  });
});

/**
 * P3-4：enforce 下 copilot 路由不再降级为原生凭证，所以「能不能走」必须在建容器前
 * 判掉。
 */
describe("runCredentialScopeGate copilot 路由探测", () => {
  const copilotResolution = () => okResolution({ method: "copilot" });

  it("enforce + 非 copilot method 不触发探测", async () => {
    const copilotRoute = vi.fn(async () => ({ ok: true as const }));
    const { outcome } = await runGate({
      resolution: okResolution({ method: "apikey" }),
      copilotRoute,
    });

    expect(outcome.kind).toBe("allowed");
    expect(copilotRoute).not.toHaveBeenCalled();
  });

  it("enforce 下未注入探测时行为与今天逐字一致", async () => {
    const { outcome } = await runGate({ resolution: copilotResolution() });

    expect(outcome.kind).toBe("allowed");
  });

  it("enforce + 探测通过时放行，并按解析出的凭证 id 探测", async () => {
    const copilotRoute = vi.fn(async () => ({ ok: true as const }));
    const { outcome } = await runGate({ resolution: copilotResolution(), copilotRoute });

    expect(outcome.kind).toBe("allowed");
    expect(copilotRoute).toHaveBeenCalledWith({ credentialId: "cred_1" });
  });

  for (const [reason, error] of [
    ["proxy_unavailable", new CopilotCredentialUnusableError("credential has no material")],
    ["copilot_token_invalid", new ProviderAuthError(503, "credential was revoked")],
  ] as const) {
    it(`enforce + ${reason} → blocked，审计带 credentialId 且对外只有通用文案`, async () => {
      const copilotRoute = createCopilotRouteProbe({ getBearerForCredential: vi.fn().mockRejectedValue(error) });
      const { outcome } = await runGate({ resolution: copilotResolution(), copilotRoute });

      expect(outcome.kind).toBe("blocked");
      expect(outcome.halt).toBe(true);
      if (outcome.kind !== "blocked") throw new Error("expected blocked");
      expect(outcome.reason).toBe(reason);
      expect(outcome.audit.credentialId).toBe("cred_1");
      expect(outcome.audit.action).toBe("credential_denied");
      const result = JSON.parse(outcome.audit.result!) as Record<string, unknown>;
      expect(result).toMatchObject({ reason, retryable: false, via: "copilot_route" });
      // 子原因只进 addLog 与审计：errorMessage 会经终态备注透出给 MR 上的任何人。
      expect(outcome.errorMessage).not.toContain(reason);
      expect(outcome.comment).not.toContain(reason);
      expect(outcome.comment).not.toContain("cred_1");
      expect(outcome.logLine).toContain(reason);
    });
  }

  it("lets unexpected credential lookup errors reach the caller's retry handler", async () => {
    const failure = new Error("credential store unavailable");
    const copilotRoute = createCopilotRouteProbe({ getBearerForCredential: vi.fn().mockRejectedValue(failure) });

    await expect(runGate({ resolution: copilotResolution(), copilotRoute })).rejects.toBe(failure);
  });

  it("enforce + copilot_unreachable 且预算未耗尽 → retry，措辞不含「失效/吊销」", async () => {
    const copilotRoute = createCopilotRouteProbe({
      getBearerForCredential: vi.fn().mockRejectedValue(new CopilotUnreachableError("upstream unavailable")),
    });
    const { outcome } = await runGate({
      resolution: copilotResolution(),
      retryCount: 0,
      copilotRoute,
    });

    expect(outcome.kind).toBe("retry");
    if (outcome.kind !== "retry") throw new Error("expected retry");
    expect(outcome.reason).toBe("copilot_unreachable");
    expect(outcome.delayMs).toBe(CREDENTIAL_SCOPE_RETRY_MS);
    expect(outcome.nextRetryCount).toBe(1);
    expect(outcome.audit.credentialId).toBe("cred_1");
    expect(JSON.parse(outcome.audit.result!)).toMatchObject({ retryable: true, via: "copilot_route" });
    // GitHub 暂时不可达被写成「令牌已吊销」会把运维引向删凭证重连这条错误处置。
    expect(outcome.logLine).not.toMatch(/失效|吊销/);
  });

  it("enforce + copilot_unreachable 且预算耗尽 → blocked", async () => {
    const copilotRoute = vi.fn(async () => ({ ok: false as const, reason: "copilot_unreachable" as const }));
    const { outcome } = await runGate({
      resolution: copilotResolution(),
      retryCount: CREDENTIAL_SCOPE_RETRY_LIMIT,
      copilotRoute,
    });

    expect(outcome.kind).toBe("blocked");
    if (outcome.kind !== "blocked") throw new Error("expected blocked");
    expect(outcome.reason).toBe("copilot_unreachable");
    expect(outcome.logLine).not.toMatch(/失效|吊销/);
  });
});

describe("blockedOutcomeFrom", () => {
  it("downgrades a retry into a full blocked outcome", async () => {
    const { outcome } = await runGate({
      resolution: deniedResolution("access_check_unavailable"),
    });
    if (outcome.kind !== "retry") throw new Error("expected retry");

    const blocked = blockedOutcomeFrom(outcome, { task: createTask(), publicBaseUrl: PUBLIC_BASE_URL });

    expect(blocked.kind).toBe("blocked");
    expect(blocked.halt).toBe(true);
    expect(blocked.audit).toBe(outcome.audit);
    expect(blocked.comment).toContain(`${PUBLIC_BASE_URL}/settings`);
    expect(blocked.errorMessage).not.toContain("access_check_unavailable");
  });

  it("路由阶段的 retry 降级时用路由措辞，不说成「凭证解析被拒」", async () => {
    const copilotRoute = vi.fn(async () => ({ ok: false as const, reason: "copilot_unreachable" as const }));
    const { outcome } = await runGate({
      resolution: okResolution({ method: "copilot" }),
      copilotRoute,
    });
    if (outcome.kind !== "retry") throw new Error("expected retry");

    const blocked = blockedOutcomeFrom(outcome, { task: createTask(), publicBaseUrl: PUBLIC_BASE_URL });

    expect(blocked.kind).toBe("blocked");
    expect(blocked.logLine).toContain("Copilot 路由不可用");
    expect(blocked.logLine).not.toContain("凭证解析被拒");
    expect(blocked.errorMessage).not.toContain("copilot_unreachable");
  });
});

describe("credentialUsedAuditRecord", () => {
  it("carries the resolution facts without the label", () => {
    const task = createTask({
      mergeRequest: { iid: 5, title: "t", webUrl: "u", sourceBranch: "s", targetBranch: "main" },
      approvalActor: { gitlabUserId: 9, username: "bob" },
    });
    const record = credentialUsedAuditRecord({
      task,
      agent: "claude",
      credential: {
        credentialId: "cred_1",
        ownerUsername: "carol",
        label: "team-secret-label",
        source: "project",
        method: "copilot",
      },
    });

    expect(record.action).toBe("credential_used");
    expect(record.source).toBe("system");
    expect(record.projectId).toBe(123);
    expect(record.taskId).toBe("task_1");
    expect(record.credentialId).toBe("cred_1");
    expect(record.mergeRequestIid).toBe(5);
    expect(record.actor?.username).toBe("bob");
    expect(JSON.parse(record.result)).toEqual({
      source: "project",
      ownerUsername: "carol",
      agent: "claude",
      method: "copilot",
    });
    expect(record.result).not.toContain("team-secret-label");
  });

  it("omits the method key rather than writing undefined for a narrow attribution", () => {
    // A missing key and a null mean different things to P2-11's aggregation.
    const record = credentialUsedAuditRecord({
      task: createTask(),
      agent: "codex",
      credential: { credentialId: "cred_1", ownerUsername: "carol", label: "l", source: "system" },
    });

    expect(JSON.parse(record.result)).not.toHaveProperty("method");
    expect(record.result).not.toContain("method");
  });
});

describe("credentialAuditToStoreInput", () => {
  it("drops ownerUsername, which the audit table has no column for", () => {
    const record = credentialUsedAuditRecord({
      task: createTask(),
      agent: "codex",
      credential: { credentialId: "cred_1", ownerUsername: "carol", label: "l", source: "system" },
    });

    const input = credentialAuditToStoreInput(record);

    expect(input).not.toHaveProperty("ownerUsername");
    // It is still recoverable from the detail JSON.
    expect(JSON.parse(input.result)).toHaveProperty("ownerUsername", "carol");
  });
});

describe("hasMethod", () => {
  it("distinguishes the superset from a plain attribution", () => {
    expect(hasMethod({ credentialId: "c", ownerUsername: "o", label: "l", source: "system" })).toBe(false);
    const wide: CredentialAttributionWithMethod = {
      credentialId: "c",
      ownerUsername: "o",
      label: "l",
      source: "system",
      method: "apikey",
    };
    expect(hasMethod(wide)).toBe(true);
  });

  it("keeps the stamped payload shape identical whether or not method is present", () => {
    // method must not reach the payload, or P1-8's record shape would change.
    const resolved = { provider: "default" } as const;
    const narrow = mergeProviderResolvedPayload({}, resolved, {
      credential: { credentialId: "c", ownerUsername: "o", label: "l", source: "system" },
    });
    const withMethod: CredentialAttributionWithMethod = {
      credentialId: "c",
      ownerUsername: "o",
      label: "l",
      source: "system",
      method: "apikey",
    };
    const wide = mergeProviderResolvedPayload({}, resolved, { credential: withMethod });

    expect(wide).toEqual(narrow);
  });
});

describe("explicitCredentialIdFromTask / credentialScopeRetryCountOf", () => {
  it("reads the explicit credential id only from a well-formed payload", () => {
    expect(explicitCredentialIdFromTask(createTask())).toBeUndefined();
    expect(explicitCredentialIdFromTask(createTask({ payload: "not-an-object" }))).toBeUndefined();
    expect(explicitCredentialIdFromTask(createTask({ payload: { providerRequest: { credentialId: "" } } })))
      .toBeUndefined();
    expect(explicitCredentialIdFromTask(createTask({ payload: { providerRequest: { credentialId: "c1" } } })))
      .toBe("c1");
  });

  it("defaults a missing or malformed retry count to zero", () => {
    expect(credentialScopeRetryCountOf(createTask())).toBe(0);
    expect(credentialScopeRetryCountOf(createTask({ payload: { credentialScopeRetryCount: "2" } }))).toBe(0);
    expect(credentialScopeRetryCountOf(createTask({ payload: { credentialScopeRetryCount: -1 } }))).toBe(0);
    expect(credentialScopeRetryCountOf(createTask({ payload: { credentialScopeRetryCount: 2 } }))).toBe(2);
  });
});

describe("axRolloutCredentialWarning (2.9 R4a / R5)", () => {
  it("warns for a native OAuth (or method-less) credential not bound to the project alone, or the deployment's native login", () => {
    expect(axRolloutCredentialWarning({ agent: "codex", provider: "default", credential: { source: "system", method: "oauth" } }))
      .toBe("AX rollout warning: codex runs on AX with a native credential bound at the system layer, which Docker tasks may also refresh; bind a native OAuth credential to this project alone");
    for (const source of ["group", "explicit"] as const) {
      expect(axRolloutCredentialWarning({ agent: "claude", provider: "default", credential: { source } }), source)
        .toMatch(new RegExp(`^AX rollout warning: claude runs on AX with a native credential bound at the ${source} layer`));
    }
    expect(axRolloutCredentialWarning({ agent: "codex", provider: "default" })).toMatch(/with the deployment's native login, which Docker tasks/);
  });

  it("stays silent for a project-bound credential, a non-OAuth method, or a non-native route", () => {
    expect(axRolloutCredentialWarning({ agent: "codex", provider: "default", credential: { source: "project", method: "oauth" } })).toBeUndefined();
    expect(axRolloutCredentialWarning({ agent: "codex", provider: "default", credential: { source: "system", method: "apikey" } })).toBeUndefined();
    expect(axRolloutCredentialWarning({ agent: "claude", provider: "copilot", credential: { source: "system", method: "copilot" } })).toBeUndefined();
    expect(axRolloutCredentialWarning({ agent: "claude", provider: "custom" })).toBeUndefined();
  });

  it("gives the same answer as the worker's former inline R4a check for every credential shape (debt-list D-61)", () => {
    // Worker.executeRun's condition before D-61, copied verbatim (its caller-side guards — routed to AX under the rollout,
    // not resumed — stay in the worker): routableCredential is the credential when hasMethod reads a method on it.
    const former = (provider: string, credential?: CredentialAttribution & { method?: unknown }) => {
      const routableCredential = credential && hasMethod(credential) ? credential : undefined;
      return provider === "default" && credential?.source !== "project" && (!routableCredential || routableCredential.method === "oauth");
    };
    const sources = [undefined, "project", "group", "system", "explicit"] as const;
    const methods = [undefined, "oauth", "apikey", "copilot", ""] as const;
    for (const provider of ["default", "copilot", "custom"]) {
      for (const source of sources) {
        for (const method of source ? methods : [undefined]) {
          const credential = source
            ? { credentialId: "c1", ownerUsername: "alice", label: "L", source, ...(method === undefined ? {} : { method }) } as CredentialAttribution
            : undefined;
          const warning = axRolloutCredentialWarning({ agent: "codex", provider, credential });
          expect(warning !== undefined, `${provider}/${source}/${String(method)}`).toBe(former(provider, credential));
          if (warning) expect(warning).toBe(`AX rollout warning: codex runs on AX with ${source
            ? `a native credential bound at the ${source} layer` : "the deployment's native login"}, which Docker tasks may also refresh; bind a native OAuth credential to this project alone`);
        }
      }
    }
  });
});
