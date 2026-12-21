import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { credentialServerDir } from "../apps/server/src/credential-dirs.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import {
  AUTH_VERIFY_TIMEOUT_MS,
  getAuthSourcesOverview,
  readVerifications,
  taskAuthSource,
  type AuthSourcesOverview,
  verifyAuthSource,
  writeVerification,
} from "../apps/server/src/auth-sources.ts";
import { createEnforceServerAppWithoutCredentials } from "./helpers/enforce-app.ts";
import { ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { setModelSelection } from "../apps/server/src/model-selection.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import type { ProviderConfigInput } from "../apps/server/src/provider-config.ts";
import { seedProviderSelection } from "./helpers/provider-selection.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { encrypt, parseEncryptionKey } from "../apps/server/src/token-cipher.ts";
import { GitLabClient } from "../packages/gitlab/src/client.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { credentialsApp } from "./helpers/credentials-api.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "auth-sources-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function dirs() {
  return {
    providerAuthDir: path.join(workDir, "providers"),
    codexHome: path.join(workDir, "codex-home"),
    claudeConfigDir: path.join(workDir, "claude"),
    opencodeConfigDir: path.join(workDir, "opencode"),
  };
}

function configInput(): ProviderConfigInput {
  return {
    providerAuthDir: dirs().providerAuthDir,
    proxyBaseUrl: "http://server.internal:8787",
    proxyToken: "proxy-token-1",
  };
}

/** A successful route snapshot with no system binding for any agent. */
const noSystemRoutes = { systemCredentialRoutes: async () => ({}) };

/** Creates a `system`-bound credential row plus its binding. */
async function bindSystemCredential(
  store: InMemoryStore,
  row: {
    agent?: "codex" | "claude" | "opencode";
    runnerAgent?: "codex" | "claude";
    method: "apikey" | "copilot";
    storageDir?: string;
    verifiedOk?: boolean;
    verifiedAt?: string;
    verificationCode?: string;
  },
) {
  const credential = await store.createCredential({
    ...(row.agent ? { agent: row.agent } : {}),
    method: row.method,
    label: `system-${row.method}`,
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    ...(row.storageDir !== undefined ? { storageDir: row.storageDir } : {}),
    ...(row.verifiedOk !== undefined ? { verifiedOk: row.verifiedOk } : {}),
    ...(row.verifiedAt !== undefined ? { verifiedAt: row.verifiedAt } : {}),
    ...(row.verificationCode !== undefined ? { verificationCode: row.verificationCode } : {}),
  });
  await store.createCredentialBinding({ credentialId: credential.id, targetKind: "system", boundByUserId: 7,
    ...(row.runnerAgent ? { runnerAgent: row.runnerAgent } : {}) });
  return credential;
}

/** fetch stub covering the GitHub device flow + Copilot token endpoints. */
function githubFetcher(overrides: Record<string, () => Response> = {}): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const custom = Object.entries(overrides).find(([suffix]) => url.includes(suffix));
    if (custom) return custom[1]();
    if (url.endsWith("/login/device/code")) {
      return Response.json({
        device_code: "dev-1",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 5,
        expires_in: 900,
      });
    }
    if (url.endsWith("/login/oauth/access_token")) {
      return Response.json({ access_token: "gh-token", token_type: "bearer" });
    }
    if (url.endsWith("/copilot_internal/v2/token")) {
      return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
    }
    if (url.endsWith("/user")) {
      return Response.json({ login: "octocat" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

describe("auth source aggregation", () => {
  it("reports every agent as unconfigured with no credentials and no copilot", async () => {
    const overview = await getAuthSourcesOverview({
      providerInput: dirs(),
      copilotStatus: { connected: false },
      readOnly: false,
      credentialVerification: noSystemRoutes,
    });
    expect(overview.readOnly).toBe(false);
    // The copilot mapping is reported on BOTH routes (the console shows it
    // before switching); opencode never has one.
    expect(overview.agents.map((entry) => [entry.agent, entry.copilotModels?.slots.map((slot) => slot.key)]))
      .toEqual([
        ["codex", ["model"]],
        ["claude", [
          "ANTHROPIC_MODEL",
          "ANTHROPIC_DEFAULT_HAIKU_MODEL",
          "ANTHROPIC_DEFAULT_SONNET_MODEL",
          "ANTHROPIC_DEFAULT_OPUS_MODEL",
        ]],
        ["opencode", undefined],
      ]);
    expect(overview.agents.map(({ copilotModels: _slots, ...rest }) => rest)).toEqual([
      { agent: "codex", source: "none", configured: false, nativeConfigured: false, verified: null, effortOptions: ["low", "medium", "high", "xhigh"] },
      { agent: "claude", source: "none", configured: false, nativeConfigured: false, verified: null, effortOptions: ["low", "medium", "high", "xhigh", "max"] },
      // opencode's tiers belong to the selected model, and none is selected.
      { agent: "opencode", source: "none", configured: false, nativeConfigured: false, verified: null, effortOptions: [] },
    ]);
  });

  it("serialises concurrent verification writes instead of losing one", async () => {
    const dir = dirs().providerAuthDir;
    // Both agents share ONE record file, so two probes finishing together are
    // a read-modify-write race: unserialised, the second write was computed
    // from a snapshot taken before the first and dropped it.
    await Promise.all([
      writeVerification(dir, "codex", { ok: true, at: "2026-01-01T00:00:00.000Z", code: "ok", source: "native" }),
      writeVerification(dir, "claude", { ok: false, at: "2026-01-01T00:00:01.000Z", code: "exit_nonzero", source: "native" }),
    ]);
    const record = await readVerifications(dir);
    expect(record.codex).toMatchObject({ ok: true });
    expect(record.claude).toMatchObject({ ok: false });
  });

  it("keeps the file parseable under a burst of writes to the same agent", async () => {
    const dir = dirs().providerAuthDir;
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      writeVerification(dir, "codex", {
        ok: index % 2 === 0,
        at: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
        code: index % 2 === 0 ? "ok" : "exit_nonzero",
        source: "native",
      })));
    // Same-millisecond temp names used to collide; the file must never be left
    // truncated or half-written.
    const record = await readVerifications(dir);
    expect(record.codex).toBeDefined();
    expect((await stat(path.join(dir, "verification.json"))).mode & 0o777).toBe(0o600);
  });

  it("persists verification records at 0600 and drops unknown shapes", async () => {
    const dir = dirs().providerAuthDir;
    await writeVerification(dir, "codex", { ok: true, at: "2026-09-01T10:00:00.000Z", code: "ok", source: "native" });
    expect(await readVerifications(dir)).toEqual({
      codex: { ok: true, at: "2026-09-01T10:00:00.000Z", code: "ok", message: "验证通过", source: "native" },
    });
    const file = path.join(dir, "verification.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    await writeVerification(dir, "codex", undefined);
    expect(await readVerifications(dir)).toEqual({});

    await writeFile(file, JSON.stringify({ codex: { ok: "yes" }, claude: 5 }), "utf8");
    expect(await readVerifications(dir)).toEqual({});
  });
});

describe("task auth source (D4)", () => {
  it("prefers the recorded launch result over the current global selection", () => {
    expect(taskAuthSource(
      { agent: "claude", payload: { providerResolved: { actual: "copilot", requested: "copilot" } } },
    )).toEqual({ actual: "copilot", requested: "copilot", model: "claude-sonnet-4.5" });
  });

  it("preserves an opencode custom Provider as the recorded launch result", () => {
    expect(taskAuthSource({
      agent: "opencode",
      payload: {
        providerResolved: {
          actual: "custom",
          model: "reasoning-model",
          credentialId: "cred-custom",
          label: "internal gateway",
          source: "system",
        },
      },
    })).toEqual({
      actual: "custom",
      model: "reasoning-model",
      credentialId: "cred-custom",
      label: "internal gateway",
      source: "system",
    });
  });

  it("reports a degraded launch with its reason", () => {
    expect(taskAuthSource({
      agent: "codex",
      payload: {
        providerResolved: {
          actual: "default",
          requested: "copilot",
          degradedReason: "copilot_not_connected",
          nativeMethod: "apiKey",
        },
      },
    })).toEqual({
      actual: "default",
      requested: "copilot",
      degradedReason: "copilot_not_connected",
      nativeMethod: "apiKey",
    });
  });

  it("reports a revoked-token degradation with its own reason", () => {
    expect(taskAuthSource({
      agent: "codex",
      payload: {
        providerResolved: { actual: "default", requested: "copilot", degradedReason: "copilot_token_invalid" },
      },
    })).toMatchObject({ degradedReason: "copilot_token_invalid" });
  });

  it("reads nativeMethod from the RECORD, so it cannot change retroactively", () => {
    // The task ran on an API key. Whatever the credential store says today —
    // the operator may since have switched to OAuth — this run's fact is
    // fixed, and a record written before the field existed omits it entirely
    // rather than borrowing the current value.
    expect(taskAuthSource({
      agent: "codex",
      payload: { providerResolved: { actual: "default", nativeMethod: "apiKey" } },
    })).toEqual({ actual: "default", nativeMethod: "apiKey" });
    expect(taskAuthSource({ agent: "codex", payload: { providerResolved: { actual: "default" } } }))
      .toEqual({ actual: "default" });
  });

  it("carries the preference layers through both the provider and the opencode branch", () => {
    // opencode has no built-in Copilot fallback model, but it still runs under
    // a layered model/effort and the detail view shows the same rows there.
    const preference = {
      model: { value: "row-model", source: "project", ref: "123" },
      effort: { value: "high", source: "group", ref: "demo/frontend" },
    } as const;
    for (const agent of ["codex", "claude", "opencode"] as const) {
      expect(taskAuthSource({ agent, payload: { providerResolved: { actual: "default", preference } } })?.preference)
        .toEqual(preference);
    }
    // A task stamped before the field existed reports exactly what it did.
    expect(taskAuthSource({ agent: "codex", payload: { providerResolved: { actual: "default" } } }))
      .toEqual({ actual: "default" });
  });

  it("flags a deployment that applies no layered preference, and only then", () => {
    const record = { providerResolved: { actual: "default", model: "file-model" } };
    for (const agent of ["codex", "claude", "opencode"] as const) {
      expect(taskAuthSource({ agent, payload: record }, { preferenceDisabled: true })?.preferenceDisabled).toBe(true);
      // An enforce deployment has nothing to explain.
      expect(taskAuthSource({ agent, payload: record }, { preferenceDisabled: false })?.preferenceDisabled)
        .toBeUndefined();
      // Neither does a run that really did resolve from a layer — the flag
      // would contradict the layer shown on the very next row.
      const withLayer = {
        providerResolved: { actual: "default", preference: { model: { value: "row-model", source: "project" } } },
      };
      const resolved = taskAuthSource({ agent, payload: withLayer }, { preferenceDisabled: true });
      expect(resolved?.preferenceDisabled).toBeUndefined();
      expect(resolved?.preference).toEqual({ model: { value: "row-model", source: "project" } });
    }
    // Callers that pass no options keep today's shape exactly.
    expect(taskAuthSource({ agent: "codex", payload: record })).toEqual({ actual: "default", model: "file-model" });
  });

  it("reports no auth source for tasks that predate the write-back", () => {    // Deliberately NOT the current global selection: the console states this
    // as a fact about the run, and today's selection is not evidence about a
    // run that happened before it was set. No record → no fact.
    expect(taskAuthSource({ agent: "claude", payload: {} })).toBeUndefined();
    expect(taskAuthSource({ agent: "codex", payload: null })).toBeUndefined();
    // Agents with no provider support get no field at all rather than a guess.
    expect(taskAuthSource({ agent: "opencode", payload: {} })).toBeUndefined();
  });

  it("ignores a malformed providerResolved record rather than guessing", () => {
    expect(taskAuthSource({ agent: "codex", payload: { providerResolved: { actual: "bogus" } } }))
      .toBeUndefined();
    expect(taskAuthSource({ agent: "codex", payload: { providerResolved: "copilot" } }))
      .toBeUndefined();
    // An unrecognised method is dropped, not passed through.
    expect(taskAuthSource({
      agent: "codex",
      payload: { providerResolved: { actual: "default", nativeMethod: "smartcard" } },
    })).toEqual({ actual: "default" });
  });
  it("passes credential attribution through for provider and opencode tasks alike", () => {
    const attribution = {
      credentialId: "cred_1",
      ownerUsername: "alice",
      label: "team-key",
      source: "group",
    } as const;
    expect(taskAuthSource({
      agent: "claude",
      payload: { providerResolved: { actual: "default", nativeMethod: "apiKey", ...attribution } },
    })).toEqual({ actual: "default", nativeMethod: "apiKey", ...attribution });
    // opencode never routes through a provider, but "whose credential ran
    // this" is still a fact its task page shows.
    expect(taskAuthSource({
      agent: "opencode",
      payload: { providerResolved: { actual: "default", ...attribution } },
    })).toEqual({ actual: "default", ...attribution });
  });

  it("prefers the model recorded at launch over today's default mapping", () => {
    // The mapping is operator-configurable, so a run's model is a fact of the
    // record; only pre-mapping records fall back to the built-in suggestion.
    expect(taskAuthSource({
      agent: "claude",
      payload: { providerResolved: { actual: "copilot", model: "claude-opus-4.6" } },
    })).toMatchObject({ model: "claude-opus-4.6" });
    expect(taskAuthSource({ agent: "claude", payload: { providerResolved: { actual: "copilot" } } }))
      .toMatchObject({ model: "claude-sonnet-4.5" });
    expect(taskAuthSource({ agent: "codex", payload: { providerResolved: { actual: "copilot" } } }))
      .toMatchObject({ model: "gpt-5" });
  });
});

describe("auth source HTTP routes", () => {
  it("serves the aggregate and retires writes to the legacy native file", async () => {
    const harness = await createHarness();
    try {
      const empty = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({
        copilot: { connected: false },
        readOnly: false,
        agents: [{ agent: "codex", source: "none" }, { agent: "claude", source: "none" }, { agent: "opencode", source: "none" }],
      });

      const config = dirs();
      await writeCredentialMaterial(config.codexHome, "codex", "apiKey", "sk-original");
      const file = path.join(config.codexHome, "auth.json");
      const original = await readFile(file, "utf8");
      for (const source of ["apiKey", "oauth"]) {
        const update = await harness.app.inject({
          method: "PUT",
          url: "/api/auth-sources/codex",
          payload: { source, value: "replacement-secret" },
        });
        expect(update.statusCode).toBe(410);
        expect(update.json()).toMatchObject({
          code: "legacy_native_credential_write_retired",
          error: expect.stringContaining("Runner 凭证路由"),
        });
        expect(update.body).not.toContain("replacement-secret");
      }
      expect(await readFile(file, "utf8")).toBe(original);
      expect(await harness.store.listAuditEvents({ projectId: 0 })).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("reports source, configured and verified from the agent's system binding", async () => {
    const harness = await createHarness();
    try {
      await bindSystemCredential(harness.store, {
        agent: "codex",
        method: "apikey",
        verifiedOk: true,
        verifiedAt: "2026-09-01T00:00:00.000Z",
        verificationCode: "ok",
      });
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(read.statusCode).toBe(200);
      const agents = read.json<{ agents: Array<Record<string, unknown>> }>().agents;
      expect(agents.find((entry) => entry.agent === "codex")).toMatchObject({
        source: "apiKey",
        configured: true,
        verified: { ok: true, at: "2026-09-01T00:00:00.000Z", code: "ok", message: "验证通过" },
      });
      // No binding for claude: unconfigured, whatever is on disk.
      expect(agents.find((entry) => entry.agent === "claude")).toMatchObject({
        source: "none",
        configured: false,
        verified: null,
      });
    } finally {
      await harness.close();
    }
  });

  // `PUT /api/auth-sources/:agent/model` was removed in the consolidation
  // phase (models are set through PUT /api/preferences/system, covered in
  // tests/preferences-api.test.ts). What stays here is the aggregate's side:
  // a stored model shows on its agent only, and clearing it removes it.
  it("reports a stored per-agent default model on the aggregate", async () => {
    const harness = await createHarness();
    try {
      await setModelSelection(dirs(), "claude", { model: "claude-sonnet-4-5" });
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(read.json<{ agents: Array<{ agent: string; model?: string }> }>().agents.find((a) => a.agent === "claude"))
        .toMatchObject({ model: "claude-sonnet-4-5" });
      expect(read.json<{ agents: Array<{ agent: string; model?: string }> }>().agents.find((a) => a.agent === "codex")?.model)
        .toBeUndefined();

      await setModelSelection(dirs(), "claude", { model: null });
      const cleared = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(cleared.json<{ agents: Array<{ agent: string; model?: string }> }>().agents.find((a) => a.agent === "claude")?.model)
        .toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it("no longer serves the removed PUT /api/auth-sources/:agent/model", async () => {
    const harness = await createHarness();
    try {
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/claude/model",
        headers: { origin: "http://localhost:8787" },
        payload: { model: "claude-sonnet-4-5" },
      })).statusCode).toBe(404);
    } finally {
      await harness.close();
    }
  });

  it("validates the body and the agent name", async () => {
    const harness = await createHarness();
    try {
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/gemini",
        payload: { source: "apiKey", value: "sk-x" },
      })).statusCode).toBe(404);

      // OpenCode is auth-configurable, but does not support a Copilot route.
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/opencode",
        payload: { source: "apiKey", value: "sk-x" },
      })).statusCode).toBe(410);
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/opencode",
        payload: { source: "copilot" },
      })).statusCode).toBe(400);

      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "loginShell", value: "sk-x" },
      })).statusCode).toBe(400);

      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "apiKey" },
      })).statusCode).toBe(410);

      expect((await harness.app.inject({
        method: "POST",
        url: "/api/auth-sources/gemini/verify",
      })).statusCode).toBe(404);
    } finally {
      await harness.close();
    }
  });

  it("configures the copilot model mapping, and reports the effective list", async () => {
    let actor = 7;
    vi.stubGlobal("fetch", githubFetcher({
      "/oauth/token": () => Response.json({ access_token: "at", refresh_token: "rt", expires_in: 7200, scope: "api write_repository" }),
      "/api/v4/user": () => Response.json({ id: actor, username: actor === 7 ? "alice" : "bob", name: "Manager" }),
    }));
    const scopedCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential").mockResolvedValue({
      models: [{ id: "gpt-5.1", name: "GPT-5.1", vendor: "OpenAI" }], fetchedAt: "2026-12-06T00:00:00Z",
    });
    const legacyCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModels");
    const harness = await createHarness(undefined, { oauth: true, managers: ["alice", "bob"] });
    try {
      const cookie = await signIn(harness.app);
      await harness.app.inject({
        headers: { cookie, origin: "http://localhost:8787" },
        method: "POST",
        url: "/api/providers/copilot/device-flow/poll",
        payload: { deviceCode: "dev-1" },
      });
      // Routing comes from the system binding, not a deployment-wide switch.
      const credential = await bindSystemCredential(harness.store, { method: "copilot", runnerAgent: "codex" });

      const set = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex/copilot-models",
        headers: { cookie, origin: "http://localhost:8787" },
        payload: { models: { model: "gpt-5.1" } },
      });
      expect(set.statusCode).toBe(200);
      const codex = set.json<{
        copilot: { catalog?: { models: Array<{ id: string }> }; catalogError?: string };
        agents: Array<{ agent: string; models?: string[]; copilotModels?: { slots: Array<{ key: string; model?: string }> } }>;
      }>();
      // The effective list the card shows follows the override.
      expect(codex.agents.find((entry) => entry.agent === "codex")).toMatchObject({
        models: ["gpt-5.1"],
        copilotModels: { slots: [{ key: "model", model: "gpt-5.1" }] },
      });
      expect(codex.copilot.catalog?.models).toEqual([{ id: "gpt-5.1", name: "GPT-5.1", vendor: "OpenAI" }]);
      expect(codex.copilot.catalogError).toBeUndefined();
      expect(scopedCatalog).toHaveBeenCalledWith(credential.id);
      expect(legacyCatalog).not.toHaveBeenCalled();
      expect(await harness.store.listCredentialBindingsByTarget("system")).toEqual([
        expect.objectContaining({ credentialId: credential.id, modelMapping: { model: "gpt-5.1" } }),
      ]);
      expect((await harness.store.listAuditEvents({ projectId: 0 })).map((event) => event.result))
        .toContain("copilot_models:codex:model=gpt-5.1");

      // An unknown slot is a 400; opencode has no mapping at all (404).
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex/copilot-models",
        headers: { cookie, origin: "http://localhost:8787" },
        payload: { models: { ANTHROPIC_MODEL: "claude-sonnet-4.5" } },
      })).statusCode).toBe(400);
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/opencode/copilot-models",
        headers: { cookie, origin: "http://localhost:8787" },
        payload: { models: null },
      })).statusCode).toBe(404);
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex/copilot-models",
        headers: { cookie, origin: "http://localhost:8787" },
        payload: { models: "gpt-5.1" },
      })).statusCode).toBe(400);

      // `models: null` clears every slot back to the suggestions.
      const reset = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex/copilot-models",
        headers: { cookie, origin: "http://localhost:8787" },
        payload: { models: null },
      });
      expect(reset.json<{ agents: Array<{ agent: string; models?: string[] }> }>().agents
        .find((entry) => entry.agent === "codex")?.models).toEqual(["gpt-5"]);
      actor = 8;
      const other = await signIn(harness.app);
      const denied = await harness.app.inject({
        method: "PUT", url: "/api/auth-sources/codex/copilot-models",
        headers: { cookie: other, origin: "http://localhost:8787" },
        payload: { models: { model: "gpt-5.1" } },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toContain("只能管理自己的凭证模型");
    } finally {
      await harness.close();
    }
  });

  it("degrades to a catalog error instead of failing the whole overview", async () => {
    vi.stubGlobal("fetch", githubFetcher());
    vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential").mockRejectedValue(new Error("catalog unavailable"));
    const harness = await createHarness();
    try {
      await harness.app.inject({
        method: "POST",
        url: "/api/providers/copilot/device-flow/poll",
        payload: { deviceCode: "dev-1" },
      });
      await bindSystemCredential(harness.store, { method: "copilot", runnerAgent: "claude" });
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(read.statusCode).toBe(200);
      const body = read.json<{ copilot: { catalog?: unknown; catalogError?: string } }>();
      expect(body.copilot.catalog).toBeUndefined();
      expect(body.copilot.catalogError).toContain("无法获取 Copilot 模型目录");
      // A failure text must never carry a bearer.
      expect(read.body).not.toContain("copilot-bearer");
    } finally {
      await harness.close();
    }
  });

  it("omits the catalog when only the legacy connection exists", async () => {
    vi.stubGlobal("fetch", githubFetcher());
    const legacyCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModels");
    const scopedCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential");
    const harness = await createHarness();
    try {
      await harness.app.inject({
        method: "POST", url: "/api/providers/copilot/device-flow/poll", payload: { deviceCode: "dev-1" },
      });
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      const copilot = read.json<{ copilot: Record<string, unknown> }>().copilot;
      expect(copilot.connected).toBe(true);
      expect(copilot).not.toHaveProperty("catalog");
      expect(legacyCatalog).not.toHaveBeenCalled();
      expect(scopedCatalog).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("caps a native probe at 60 seconds", () => {
    expect(AUTH_VERIFY_TIMEOUT_MS).toBe(60_000);
  });

});

describe("auth source manager gate", () => {
  /**
   * Both cases run against identical on-disk state — one codex API key plus a
   * successful verdict — so every difference in the response comes from WHO is
   * asking, not from what is stored.
   */
  async function seedCodexMaterial(store: InMemoryStore) {
    await writeCredentialMaterial(dirs().codexHome, "codex", "apiKey", "sk-1");
    // `message` is derived from `code` on read, so the row carries only the
    // closed-vocabulary fields.
    await bindSystemCredential(store, {
      agent: "codex",
      method: "apikey",
      verifiedOk: true,
      verifiedAt: "2024-05-01T00:00:00.000Z",
      verificationCode: "ok",
    });
  }

  it("lets a signed-in non-manager read the aggregate behind a lock and refuses writes", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: "at",
          refresh_token: "rt",
          expires_in: 7200,
          scope: "api write_repository",
        });
      }
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ id: 7, username: "mallory", name: "Mallory" });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    // Write scope but NOT on the allowlist: the case the lock exists for.
    const harness = await createHarness(undefined, { oauth: true, managers: ["alice"] });
    await seedCodexMaterial(harness.store);
    try {
      const cookie = await signIn(harness.app);
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources", headers: { cookie } });
      // Crucially NOT 403: the console renders a locked card over real state.
      expect(read.statusCode).toBe(200);
      expect(read.json()).toMatchObject({ readOnly: true });

      // The skeleton survives; only the operator-facing detail text is cut.
      // `ui-auth-sources.test.ts`'s "non-manager overview shape (#82)" asserts
      // the client half of this same contract.
      const codex = read.json<{ agents: Array<Record<string, unknown>> }>().agents
        .find((entry) => entry.agent === "codex")!;
      for (const key of ["agent", "source", "configured", "nativeConfigured", "effortOptions"]) {
        expect(codex).toHaveProperty(key);
      }
      // The row's verdict is {ok, at, code} plus the derived `message`, which
      // is operator detail, so a non-manager does not see it — an exact key
      // set, not just "no message".
      expect(Object.keys(codex.verified as object).sort()).toEqual(["at", "code", "ok"]);
      expect(codex.verified).not.toHaveProperty("message");
      expect(read.body).not.toContain("验证通过");

      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        headers: { cookie, origin: "http://localhost:8787" },
        payload: { source: "apiKey", value: "sk-overwritten" },
      })).statusCode).toBe(403);

      expect((await harness.app.inject({
        method: "POST",
        url: "/api/auth-sources/codex/verify",
        headers: { cookie, origin: "http://localhost:8787" },
      })).statusCode).toBe(403);

      // A refused write must not have reached the material either.
      expect(await readFile(path.join(dirs().codexHome, "auth.json"), "utf8")).toContain("sk-1");
    } finally {
      await harness.close();
    }
  });

  it("reports readOnly:false for an allowlisted manager, detail included", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 7200, scope: "api write_repository" });
      }
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ id: 8, username: "alice", name: "Alice" });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    const harness = await createHarness(undefined, { oauth: true, managers: ["alice"] });
    await seedCodexMaterial(harness.store);
    try {
      const cookie = await signIn(harness.app);
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources", headers: { cookie } });
      expect(read.json()).toMatchObject({ readOnly: false });
      const codex = read.json<{ agents: Array<Record<string, unknown>> }>().agents
        .find((entry) => entry.agent === "codex")!;
      expect(codex.verified).toHaveProperty("message", "验证通过");
    } finally {
      await harness.close();
    }
  });

  it("serves the real scoped system catalog with the legacy proxy disabled and its connection retained", async () => {
    const legacyIdentity = "synthetic-legacy-github-identity";
    const scopedIdentity = "synthetic-scoped-github-identity";
    const scopedBearer = "synthetic-scoped-bearer";
    const oldProxyToken = "synthetic-legacy-proxy-token";
    const model = "gpt-5.1";
    const legacy = { githubToken: legacyIdentity, login: "legacy-fixture", connectedAt: "2026-01-01T00:00:00.000Z" };
    const authDir = dirs().providerAuthDir;
    await mkdir(authDir);
    await writeFile(path.join(authDir, "github-copilot.json"), JSON.stringify(legacy), { mode: 0o600 });
    await writeFile(path.join(authDir, "proxy-token"), oldProxyToken, { mode: 0o600 });

    let actor = { id: 7, username: "alice" };
    let exchanges = 0;
    let catalogRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: `synthetic-user-${actor.id}`, refresh_token: `synthetic-refresh-${actor.id}`,
          expires_in: 7200, scope: "api write_repository" });
      }
      if (url.endsWith("/api/v4/user")) return Response.json(actor);
      if (url.endsWith("/api/v4/users/7")) return Response.json({ id: 7, username: "alice", state: "active" });
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://api.github.com/copilot_internal/v2/token") {
        expect(authorization).toBe(`token ${scopedIdentity}`);
        exchanges++;
        return Response.json({ token: scopedBearer, expires_at: Math.floor(Date.now() / 1000) + 1_800 });
      }
      if (url === `${COPILOT_API_BASE}/models`) {
        expect(authorization).toBe(`Bearer ${scopedBearer}`);
        catalogRequests++;
        return Response.json({ data: [{ id: model, name: "Scoped model" }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    const harness = await createHarness(undefined, { oauth: true, managers: ["alice"], scopedCutover: true });
    try {
      expect(harness.config.providerProxyToken).toBeUndefined();
      const key = parseEncryptionKey(harness.config.gitlabUserTokenEncryptionKey);
      expect(key).toBeDefined();
      const credential = await harness.store.createCredential({ method: "copilot", label: "fixture-scoped", ownerGitlabUserId: 7,
        ownerUsername: "alice", encryptedMaterial: Buffer.from(encrypt(scopedIdentity, key)) });
      await harness.store.createCredentialBinding({ credentialId: credential.id, targetKind: "system", runnerAgent: "codex",
        modelMapping: { model }, boundByUserId: 7 });

      for (const { user, readOnly } of [{ user: actor, readOnly: false }, { user: { id: 8, username: "mallory" }, readOnly: true }]) {
        actor = user;
        const cookie = await signIn(harness.app);
        const response = await harness.app.inject({ method: "GET", url: "/api/auth-sources", headers: { cookie } });
        expect(response.statusCode).toBe(200);
        const overview = response.json<AuthSourcesOverview>();
        expect(overview.readOnly).toBe(readOnly);
        expect(overview.copilot).toMatchObject({ connected: true, login: legacy.login, connectedAt: legacy.connectedAt,
          catalog: { models: [{ id: model, name: "Scoped model" }] } });
        expect(overview.copilot).not.toHaveProperty("catalogError");
        expect(overview.agents.find(entry => entry.agent === "codex")).toMatchObject({ source: "copilot", configured: true,
          models: [model], copilotModels: { slots: [{ key: "model", model, inCatalog: true }] } });
        for (const secret of [legacyIdentity, scopedIdentity, scopedBearer, oldProxyToken]) expect(response.body).not.toContain(secret);
      }
      expect(exchanges).toBe(1);
      expect(catalogRequests).toBe(1);
      expect(await readFile(path.join(authDir, "github-copilot.json"), "utf8")).toBe(JSON.stringify(legacy));
      expect(await readFile(path.join(authDir, "proxy-token"), "utf8")).toBe(oldProxyToken);
    } finally {
      await harness.close();
    }
  });
});

describe("operator API derives the D4 field for every task-shaped response", () => {
  it("decorates a task from its own payload, with no extra argument to forget", () => {
    const task = {
      id: "t-1",
      agent: "codex",
      status: "COMPLETED",
      payload: { providerResolved: { actual: "default", nativeMethod: "apiKey" } },
    } as never;
    // Derived INSIDE the serialiser and entirely from the task's own record,
    // so every call site (task list, task detail, approvals) carries the field
    // and none of them needs an overview read on the hot path.
    expect(taskForOperatorApi(task).authSource)
      .toEqual({ actual: "default", nativeMethod: "apiKey" });
    // A task with no launch record carries no field, rather than a guess.
    const unlaunched = { id: "t-2", agent: "codex", status: "PENDING", payload: {} } as never;
    expect(taskForOperatorApi(unlaunched).authSource).toBeUndefined();
  });

  it("tells the console nothing about disabled layered preferences when they apply", async () => {
    // The console must not read deployment env vars, so the answer to "would a
    // project's saved model have been injected" has to ride on the response.
    const seed = async (harness: Awaited<ReturnType<typeof createHarness>>) => {
      const task = await harness.store.createTask({
        trigger: "MR_ASSIGNED_REVIEW",
        project: { id: 123, pathWithNamespace: "group/project" },
        mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
        agent: "codex",
        payload: { object_kind: "merge_request", providerResolved: { actual: "default" } },
      });
      const response = await harness.app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      expect(response.statusCode).toBe(200);
      return response.json<{ task: { authSource?: { preferenceDisabled?: boolean } } }>().task.authSource;
    };

    // A configured layer really does win, so there is nothing to warn about.
    const enforce = await createHarness({} as DockerAgentRunner);
    try {
      expect(await seed(enforce)).toEqual({ actual: "default" });
    } finally {
      await enforce.close();
    }
  });
});

describe("verification lifecycle invariants", () => {
  it("clears every stored verdict when a new GitHub account connects", async () => {
    vi.stubGlobal("fetch", githubFetcher());
    const harness = await createHarness();
    try {
      await writeVerification(dirs().providerAuthDir, "codex", {
        ok: false,
        at: "2026-01-01T00:00:00.000Z",
        code: "copilot_exchange_failed",
        source: "copilot",
      });
      await harness.app.inject({
        method: "POST",
        url: "/api/providers/copilot/device-flow/poll",
        payload: { deviceCode: "dev-1" },
      });
      // The stored failure described the PREVIOUS token. Keeping it would make
      // a freshly connected account read as broken until someone re-verified.
      expect(await readVerifications(dirs().providerAuthDir)).toEqual({});
    } finally {
      await harness.close();
    }
  });

});

describe("auth-sources enforce route authority", () => {
  it("serves an unconfigured overview and rejects verification with HTTP 409 when no binding exists", async () => {
    const checkAuth = vi.fn();
    await writeCredentialMaterial(dirs().codexHome, "codex", "apiKey", "sk-stale");
    const harness = await createHarness({ checkAuth } as unknown as DockerAgentRunner);
    try {
      const overview = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(overview.statusCode).toBe(200);
      expect(overview.json().agents.find((entry: { agent: string }) => entry.agent === "codex"))
        .toMatchObject({ source: "none", configured: false, nativeConfigured: false, verified: null });
      const verify = await harness.app.inject({ method: "POST", url: "/api/auth-sources/codex/verify" });
      expect(verify.statusCode).toBe(409);
      expect(verify.json()).toEqual({ error: "请先为此 Runner 绑定可用的系统凭证" });
      expect(checkAuth).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("returns HTTP 503 for both overview and verification when the resolver is unavailable", async () => {
    const checkAuth = vi.fn();
    const harness = await credentialsApp({
      oauth: false,
      runner: { checkAuth },
      launchGate: {
        preflight: async () => ({ admit: true, payload: {} }),
        resolvePreferredAgent: async () => undefined,
        resolveSystemCredential: async () => ({ ok: false, reason: "access_check_unavailable", retryable: true, exclusions: [] }),
      },
    });
    try {
      for (const request of [
        { method: "GET", url: "/api/auth-sources" },
        { method: "POST", url: "/api/auth-sources/codex/verify" },
      ] as const) {
        const response = await harness.app.inject(request);
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ error: "暂时无法确认 Runner 凭证路由，请稍后重试" });
      }
      expect(checkAuth).not.toHaveBeenCalled();
    } finally {
      await harness.cleanup();
    }
  });

  it.each(["default", "copilot"] as const)("ignores stale %s files when a successful snapshot has no route", async (provider) => {
    const config = dirs();
    await writeCredentialMaterial(config.codexHome, "codex", "apiKey", "sk-stale");
    await seedProviderSelection(configInput(), "codex", provider);
    await writeVerification(config.providerAuthDir, "codex", {
      ok: true, at: "2026-09-17T10:00:00.000Z", code: "ok", source: "native",
    });
    const overview = await getAuthSourcesOverview({
      providerInput: config, copilotStatus: { connected: true }, readOnly: false,
      credentialVerification: {
        systemCredentialRoutes: async () => ({
          claude: { credentialId: "claude-copilot", method: "copilot", verification: { ok: true, code: "ok" } },
        }),
      },
    });
    expect(overview.agents.find((entry) => entry.agent === "codex")).toMatchObject({
      source: "none", configured: false, nativeConfigured: false, verified: null,
    });
    expect(overview.agents.find((entry) => entry.agent === "claude")).toMatchObject({
      source: "copilot", configured: true, verified: { ok: true },
    });
  });

  it.each([
    { method: "apikey", source: "apiKey", nativeMethod: "apiKey" },
    { method: "oauth", source: "oauth", nativeMethod: "oauth" },
    { method: "openai_responses", source: "custom", nativeMethod: undefined },
  ] as const)("shows the winning $method row instead of stale Copilot selection", async ({ method, source, nativeMethod }) => {
    const config = dirs();
    await seedProviderSelection(configInput(), "codex", "copilot");
    const overview = await getAuthSourcesOverview({
      providerInput: config, copilotStatus: { connected: true }, readOnly: false,
      credentialVerification: {
        systemCredentialRoutes: async () => ({
          codex: { credentialId: "selected", method, verification: { ok: true, code: "ok" } },
        }),
      },
    });
    const codex = overview.agents.find((entry) => entry.agent === "codex");
    expect(codex).toMatchObject({
      source, configured: true, nativeConfigured: nativeMethod !== undefined, verified: { ok: true, code: "ok" },
    });
    expect(codex?.nativeMethod).toBe(nativeMethod);
  });

  it("reports an unavailable snapshot instead of falling back to global credentials", async () => {
    const config = dirs();
    await writeCredentialMaterial(config.codexHome, "codex", "apiKey", "sk-stale");
    await expect(getAuthSourcesOverview({
      providerInput: config, copilotStatus: { connected: true }, readOnly: false,
      credentialVerification: {
        systemCredentialRoutes: async () => { throw new Error("database unavailable"); },
      },
    })).rejects.toMatchObject({ statusCode: 503, message: "暂时无法确认 Runner 凭证路由，请稍后重试" });
  });

  it.each(["default", "copilot"] as const)("refuses verification without a binding despite stale %s files", async (provider) => {
    const config = dirs();
    await writeCredentialMaterial(config.codexHome, "codex", "apiKey", "sk-stale");
    await seedProviderSelection(configInput(), "codex", provider);
    const verifier = { checkCredential: vi.fn() };
    await expect(verifyAuthSource({
      agent: "codex",
      systemCredentialRoutes: async () => ({}), verifier,
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(verifier.checkCredential).not.toHaveBeenCalled();
    expect(await readVerifications(config.providerAuthDir)).toEqual({});
  });

  it("refuses verification when the route snapshot cannot be read", async () => {
    const verifier = { checkCredential: vi.fn() };
    await expect(verifyAuthSource({
      agent: "codex",
      systemCredentialRoutes: async () => { throw new Error("database unavailable"); }, verifier,
    })).rejects.toMatchObject({ statusCode: 503 });
    expect(verifier.checkCredential).not.toHaveBeenCalled();
  });

  it.each(["apikey", "copilot", "openai_responses"] as const)("verifies the actual selected %s credential", async (method) => {
    const verifier = {
      checkCredential: vi.fn(async () => ({ verified: { ok: true, at: null, code: "ok" as const } })),
    };
    const outcome = await verifyAuthSource({
      agent: "codex",
      systemCredentialRoutes: async () => ({ codex: { credentialId: "selected", method } }), verifier,
    });
    expect(verifier.checkCredential).toHaveBeenCalledWith("selected");
    expect(outcome.verified.ok).toBe(true);
  });
});

/** Drives the OAuth start/callback pair and returns the session cookie. */
async function signIn(app: Awaited<ReturnType<typeof createHarness>>["app"]): Promise<string> {
  const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const callback = await app.inject({
    method: "GET",
    url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
    headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
  });
  return cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
}

function cookieHeader(value: string | string[] | undefined, name?: string): string {
  const cookies = Array.isArray(value) ? value : [String(value ?? "")];
  const cookie = name ? cookies.find((item) => item.startsWith(`${name}=`)) : cookies[0];
  return String(cookie).split(";")[0]!;
}

async function createHarness(
  runner: DockerAgentRunner = {} as DockerAgentRunner,
  options: {
    oauth?: boolean;
    managers?: string[];
    scopedCutover?: true;
    /** Per-credential storage roots, needed when a test verifies a bound native row. */
    credentialRoots?: boolean;
  } = {},
) {
  const config: AppConfig = {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    ...(options.scopedCutover ? { providerProxyLegacyToken: false } : {}),
    // Real OAuth config flips `userAuth.enabled` on; with no session cookie
    // every request is an anonymous non-manager.
    ...(options.oauth
      ? {
        gitlabOAuthClientId: "client-id",
        gitlabOAuthClientSecret: "client-secret",
        gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        ...(options.managers ? { agentAuthManagerUsers: options.managers } : {}),
      }
      : {}),
    ...(options.credentialRoots
      ? { credentialsRoot: path.join(workDir, "credentials"), credentialsRootHost: "/host/credentials" }
      : {}),
    ...dirs(),
  };
  const store = new InMemoryStore();
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  // Its own setup: the app keeps this very object, as it did when the harness named a mode.
  ownCredentialSetup(config);
  const app = await createEnforceServerAppWithoutCredentials({
    config,
    store,
    queue,
    runner,
    sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
    // The cutover case also exercises the system credential selection used in production.
    launchGate: options.scopedCutover ? createTaskLaunchGate({ config, store,
      gitlab: new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken }), cache: createCredentialResolverCache(),
    }) : {
      preflight: async () => ({ admit: true as const, payload: {} }),
      resolvePreferredAgent: async () => undefined,
    },
  });
  return {
    app,
    store,
    config,
    close: async () => {
      await app.close();
    },
  };
}

describe("opencode model catalog route", () => {
  const SAMPLE = [
    "github-copilot/claude-fable-5.1",
    "{",
    '  "id": "claude-fable-5.1",',
    '  "providerID": "github-copilot",',
    '  "name": "Claude Fable 5.1",',
    '  "capabilities": { "reasoning": true },',
    '  "limit": { "context": 200000 },',
    '  "variants": { "low": {}, "high": {} }',
    "}",
    "",
  ].join("\n");

  it("refreshes the catalog through the runner and serves it on the overview", async () => {
    const listModels = vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout(SAMPLE);
      return 0;
    });
    const harness = await createHarness({ listModels } as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      await bindOpencodeCredential(harness);
      const refresh = await harness.app.inject({
        method: "POST",
        url: "/api/auth-sources/opencode/models/refresh",
      });
      expect(refresh.statusCode).toBe(200);
      // The probe runs like a verify: throwaway container, deployment image.
      expect(listModels).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: "opencode",
          runnerImage: "runner:latest",
          taskId: expect.stringMatching(/^auth-models-opencode-\d+-[0-9a-f]{8}$/),
        }),
        expect.any(Object),
      );
      const entry = refresh.json<{ agents: Array<Record<string, unknown>> }>().agents
        .find((item) => item.agent === "opencode");
      expect(entry?.catalog).toMatchObject({
        models: [expect.objectContaining({
          id: "github-copilot/claude-fable-5.1",
          provider: "github-copilot",
          variants: ["low", "high"],
        })],
      });
      // Persisted, so a later read (a fresh GET) still has it.
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(read.body).toContain("github-copilot/claude-fable-5.1");
      expect(JSON.parse(await readFile(
        path.join(dirs().providerAuthDir, "opencode-models.json"),
        "utf8",
      ))).toMatchObject({ models: [{ id: "github-copilot/claude-fable-5.1" }] });
    } finally {
      await harness.close();
    }
  });

  it("offers the selected model's variants as effort options", async () => {
    const listModels = vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout(SAMPLE);
      return 0;
    });
    const harness = await createHarness({ listModels } as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      await bindOpencodeCredential(harness);
      await harness.app.inject({ method: "POST", url: "/api/auth-sources/opencode/models/refresh" });
      await setModelSelection(dirs(), "opencode", { model: "github-copilot/claude-fable-5.1", effort: "high" });
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(read.statusCode).toBe(200);
      const entry = read.json<{ agents: Array<Record<string, unknown>> }>().agents
        .find((item) => item.agent === "opencode");
      expect(entry).toMatchObject({
        model: "github-copilot/claude-fable-5.1",
        effort: "high",
        effortOptions: ["low", "high"],
      });
    } finally {
      await harness.close();
    }
  });

  it("404s for agents with no catalog and 503s when the runner cannot probe", async () => {
    const harness = await createHarness({} as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      await bindOpencodeCredential(harness);
      const wrongAgent = await harness.app.inject({
        method: "POST",
        url: "/api/auth-sources/codex/models/refresh",
      });
      expect(wrongAgent.statusCode).toBe(404);
      // No listModels on the runner at all — the deployment cannot probe.
      const unavailable = await harness.app.inject({
        method: "POST",
        url: "/api/auth-sources/opencode/models/refresh",
      });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json()).toMatchObject({ error: expect.stringContaining("运行器不可用") });
    } finally {
      await harness.close();
    }
  });

  /** The verify route probes the system-bound row, so give opencode one with material on disk. */
  async function bindOpencodeCredential(harness: Awaited<ReturnType<typeof createHarness>>) {
    const storageDir = "system-opencode";
    await writeCredentialMaterial(
      credentialServerDir(harness.config, storageDir),
      "opencode",
      "json",
      JSON.stringify({ anthropic: { type: "api", key: "sk-oc-1" } }),
    );
    await bindSystemCredential(harness.store, { agent: "opencode", method: "apikey", storageDir });
  }

  it("populates the catalog as a side effect of a successful opencode verify", async () => {
    const listModels = vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout(SAMPLE);
      return 0;
    });
    const harness = await createHarness({
      checkAuth: vi.fn(async () => 0),
      listModels,
    } as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      await bindOpencodeCredential(harness);
      const verify = await harness.app.inject({ method: "POST", url: "/api/auth-sources/opencode/verify" });
      expect(verify.statusCode).toBe(200);
      expect(verify.json()).toMatchObject({ verified: { ok: true } });
      expect(listModels).toHaveBeenCalled();
      expect(verify.body).toContain("github-copilot/claude-fable-5.1");
    } finally {
      await harness.close();
    }
  });

  it("probes the system-bound opencode credential directory, not the deployment-wide one", async () => {
    const listModels = vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout(SAMPLE);
      return 0;
    });
    const harness = await createHarness({ listModels } as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      await bindOpencodeCredential(harness);
      const refresh = await harness.app.inject({ method: "POST", url: "/api/auth-sources/opencode/models/refresh" });
      expect(refresh.statusCode).toBe(200);
      const options = listModels.mock.calls[0]![0] as {
        env: Record<string, string>;
        volumeMounts: Array<{ source: string; destination: string }>;
      };
      const credentialMount = options.volumeMounts.find((mount) => mount.source === "/host/credentials/system-opencode");
      expect(credentialMount).toBeDefined();
      expect(options.env.OPENCODE_CONFIG_DIR).toBe(credentialMount!.destination);
      // Nothing else (the deployment-wide opencode directory) lands on the config dir.
      expect(options.volumeMounts.filter((mount) => mount.destination === credentialMount!.destination)).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it("refuses to refresh without a usable system binding and never starts a probe", async () => {
    const listModels = vi.fn(async () => 0);
    const harness = await createHarness({ listModels } as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      const refresh = await harness.app.inject({ method: "POST", url: "/api/auth-sources/opencode/models/refresh" });
      expect(refresh.statusCode).toBe(409);
      expect(refresh.json()).toMatchObject({ error: "请先为此 Runner 绑定可用的系统凭证" });
      expect(listModels).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("never fails a verify because the catalog probe failed", async () => {
    const harness = await createHarness({
      checkAuth: vi.fn(async () => 0),
      listModels: vi.fn(async () => { throw new Error("docker gone"); }),
    } as unknown as DockerAgentRunner, { credentialRoots: true });
    try {
      await bindOpencodeCredential(harness);
      const verify = await harness.app.inject({ method: "POST", url: "/api/auth-sources/opencode/verify" });
      expect(verify.statusCode).toBe(200);
      expect(verify.json()).toMatchObject({ verified: { ok: true } });
    } finally {
      await harness.close();
    }
  });
});

describe("copilot catalog validation and reasoning effort on the overview", () => {
  it("marks each mapping slot against the catalog and warns about the ones missing from it", async () => {
    // The real 400 that motivated this: our default pinned an id the
    // integrator does not serve, and nothing in the console said so.
    const overview = await getAuthSourcesOverview({
      providerInput: dirs(),
      copilotStatus: { connected: true, login: "octocat" },
      readOnly: false,
      credentialVerification: { systemCredentialRoutes: async () => ({
        codex: { method: "copilot", credentialId: "codex-bound", modelMapping: { model: "gpt-5.1" } },
        claude: { method: "copilot", credentialId: "claude-bound" },
      }) },
      copilotCatalog: async credentialId => ({
        fetchedAt: "2026-01-01T00:00:00.000Z",
        models: credentialId === "codex-bound" ? [{ id: "gpt-5.1" }, { id: "claude-opus-4.5" }]
          : [{ id: "claude-sonnet-4.5" }, { id: "claude-haiku-4.5" }],
      }),
    });
    const claude = overview.agents.find((entry) => entry.agent === "claude")!;
    expect(claude.copilotModels?.slots.map((slot) => [slot.key, slot.inCatalog])).toEqual([
      ["ANTHROPIC_MODEL", true],
      ["ANTHROPIC_DEFAULT_HAIKU_MODEL", true],
      ["ANTHROPIC_DEFAULT_SONNET_MODEL", true],
      // Not in this (deliberately trimmed) catalog.
      ["ANTHROPIC_DEFAULT_OPUS_MODEL", false],
    ]);
    expect(claude.copilotModelsWarning).toBe("以下模型不在当前 Copilot 目录中：claude-opus-4.5");
    // codex's pin is served, so no warning at all.
    const codex = overview.agents.find((entry) => entry.agent === "codex")!;
    expect(codex.copilotModels?.slots[0]).toMatchObject({ key: "model", model: "gpt-5.1", inCatalog: true });
    expect(overview.copilot).not.toHaveProperty("catalog");
    expect(codex.copilotModelsWarning).toBeUndefined();
  });

  it("leaves every slot unjudged when no catalog can be read", async () => {
    const overview = await getAuthSourcesOverview({
      providerInput: dirs(),
      copilotStatus: { connected: true, login: "octocat" },
      readOnly: false,
      credentialVerification: { systemCredentialRoutes: async () => ({
        claude: { method: "copilot", credentialId: "claude-bound" },
      }) },
      // A GitHub outage must not make a working mapping look wrong.
      copilotCatalog: async () => { throw new Error("boom"); },
    });
    const claude = overview.agents.find((entry) => entry.agent === "claude")!;
    expect(claude.copilotModels?.slots.every((slot) => slot.inCatalog === undefined)).toBe(true);
    expect(claude.copilotModelsWarning).toBeUndefined();
    expect(overview.copilot.catalogError).toContain("无法获取 Copilot 模型目录");
  });

  it("reports a stored model and effort together, with the agent's effort options", async () => {
    const harness = await createHarness();
    try {
      await setModelSelection(dirs(), "claude", { model: "claude-sonnet-4-5", effort: "high" });
      const read = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(read.json<{ agents: Array<Record<string, unknown>> }>().agents.find((a) => a.agent === "claude"))
        .toMatchObject({
          model: "claude-sonnet-4-5",
          effort: "high",
          effortOptions: ["low", "medium", "high", "xhigh", "max"],
        });

      // An effort outside claude's enum is refused and must not reach disk.
      await expect(setModelSelection(dirs(), "claude", { effort: "turbo" })).rejects.toMatchObject({ statusCode: 400 });

      // Clearing the effort alone leaves the model in place.
      await setModelSelection(dirs(), "claude", { effort: null });
      const clearedClaude = (await harness.app.inject({ method: "GET", url: "/api/auth-sources" }))
        .json<{ agents: Array<Record<string, unknown>> }>().agents
        .find((a) => a.agent === "claude")!;
      expect(clearedClaude).toMatchObject({ model: "claude-sonnet-4-5" });
      expect(clearedClaude.effort).toBeUndefined();
    } finally {
      await harness.close();
    }
  });
});

describe("operator detail filtering (#82)", () => {
  async function overviewWith(operatorDetail: boolean | undefined, readOnly = false) {
    const config = dirs();
    await writeCredentialMaterial(config.codexHome, "codex", "apiKey", "sk-1");
    vi.stubGlobal("fetch", githubFetcher());
    return getAuthSourcesOverview({
      providerInput: config,
      copilotStatus: { connected: true, login: "octocat", connectedAt: "2026-09-01T00:00:00.000Z" },
      readOnly,
      credentialVerification: {
        systemCredentialRoutes: async () => ({
          codex: { credentialId: "system-codex", method: "apikey", verification: { ok: true, at: "2026-09-01T00:00:00.000Z", code: "ok" } },
          claude: { credentialId: "system-claude", method: "copilot" },
        }),
      },
      copilotCatalog: async () => { throw new Error("catalog boom"); },
      ...(operatorDetail === undefined ? {} : { operatorDetail }),
    });
  }

  it("drops only the two free-text fields and keeps the skeleton", async () => {
    const overview = await overviewWith(false);
    const codex = overview.agents.find((entry) => entry.agent === "codex")!;
    expect(codex.verified).toEqual({ ok: true, at: "2026-09-01T00:00:00.000Z", code: "ok" });
    // Everything the console renders a card from is still there.
    for (const key of ["agent", "source", "configured", "nativeConfigured", "nativeMethod", "effortOptions"]) {
      expect(codex).toHaveProperty(key);
    }
    expect(overview.copilot).not.toHaveProperty("catalogError");
    expect(overview.copilot.connected).toBe(true);
    expect(overview.copilot.login).toBe("octocat");
  });

  it("keeps the detail when the flag is absent, even for a read-only caller", async () => {
    const full = await overviewWith(undefined);
    expect(full.agents.find((entry) => entry.agent === "codex")!.verified!.message).toBe("验证通过");
    expect(full.copilot.catalogError).toBeTruthy();
    // readOnly describes mutability only; it must not double as a detail gate.
    const locked = await overviewWith(undefined, true);
    expect(locked.readOnly).toBe(true);
    expect(locked.agents.find((entry) => entry.agent === "codex")!.verified!.message).toBe("验证通过");
    expect(locked.copilot.catalogError).toBeTruthy();
  });
});

describe("GET /api/runners credential leakage guard (#82)", () => {
  it("keeps the runner overview free of credential metadata for a non-manager", async () => {
    // Today's snapshot simply has no such fields; this locks that in against a
    // future DefaultAgentState / runner-status.ts addition.
    const harness = await credentialsApp({ managers: ["ops"] });
    try {
      const response = await harness.app.inject({ method: "GET", url: "/api/runners", headers: harness.headers });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ readOnly: boolean }>().readOnly).toBe(true);
      for (const key of ["ownerUsername", "credentialId", "storageDir", "fingerprint"]) {
        expect(response.payload).not.toContain(`"${key}"`);
      }
    } finally {
      await harness.cleanup();
    }
  });
});
