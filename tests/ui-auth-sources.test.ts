import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchAuthSources, type AuthSourcesOverview } from "../apps/web/src/api.ts";
import { agentFact, authSourceLabel, credentialAttributionFact, effortFact, modelFactFor, preferenceDisabledFact, preferenceOriginSuffix } from "../apps/web/src/components/TaskSummary.tsx";
import { preferenceSourceLabel } from "../apps/web/src/task-status.ts";

const settingsSource = readFileSync(new URL("../apps/web/src/views/SettingsView.tsx", import.meta.url), "utf8");
const settingsLayoutSource = readFileSync(new URL("../apps/web/src/views/settings/SettingsLayout.tsx", import.meta.url), "utf8");
const personalPageSource = readFileSync(new URL("../apps/web/src/views/settings/PersonalSettingsPage.tsx", import.meta.url), "utf8");
const systemPageSource = readFileSync(new URL("../apps/web/src/views/settings/SystemSettingsPage.tsx", import.meta.url), "utf8");
// The section components stayed in SettingsView.tsx; the page shell that reads
// the resource and mounts them moved out. Both halves make up the contract.
const settingsShellSource = `${settingsLayoutSource}\n${settingsSource}`;
const summarySource = readFileSync(new URL("../apps/web/src/components/TaskSummary.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

const overview: AuthSourcesOverview = {
  copilot: {
    connected: true,
    login: "octocat",
    connectedAt: "2026-09-01T00:00:00.000Z",
    catalog: {
      models: [
        { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", vendor: "Anthropic" },
        { id: "gpt-5", name: "GPT-5", vendor: "OpenAI" },
      ],
      fetchedAt: "2026-09-01T00:05:00.000Z",
    },
  },
  readOnly: false,
  agents: [
    {
      agent: "codex",
      source: "apiKey",
      configured: true,
      nativeConfigured: true,
      nativeMethod: "apiKey",
      nativeUpdatedAt: "2026-09-01T00:00:00.000Z",
      verified: { ok: true, at: "2026-09-01T09:12:00.000Z", code: "ok" },
      effortOptions: ["low", "medium", "high", "xhigh"],
      copilotModels: { slots: [{ key: "model", label: "模型", defaultModel: "gpt-5", inCatalog: true }] },
    },
    {
      agent: "claude",
      source: "copilot",
      configured: true,
      nativeConfigured: false,
      verified: { ok: true, at: "2026-09-01T00:00:00.000Z", code: "ok" },
      models: ["claude-opus-4.1", "claude-haiku-4.5", "claude-sonnet-4.5"],
      effortOptions: ["low", "medium", "high", "xhigh", "max"],
      copilotModels: {
        slots: [
          { key: "ANTHROPIC_MODEL", label: "主模型", defaultModel: "claude-sonnet-4.5", inCatalog: true },
          { key: "ANTHROPIC_DEFAULT_HAIKU_MODEL", label: "Haiku 档", defaultModel: "claude-haiku-4.5", inCatalog: false },
          { key: "ANTHROPIC_DEFAULT_SONNET_MODEL", label: "Sonnet 档", defaultModel: "claude-sonnet-4.5", inCatalog: true },
          {
            key: "ANTHROPIC_DEFAULT_OPUS_MODEL",
            label: "Opus 档",
            defaultModel: "claude-sonnet-4.5",
            model: "claude-opus-4.1",
            inCatalog: false,
          },
        ],
      },
      copilotModelsWarning: "以下模型不在当前 Copilot 目录中：claude-haiku-4.5、claude-opus-4.1",
    },
    {
      agent: "opencode",
      source: "apiKey",
      configured: true,
      nativeConfigured: true,
      verified: null,
      model: "github-copilot/claude-fable-5.1",
      effort: "high",
      // opencode variants are per model, so the server sends the selected
      // model's own list rather than a fixed enum.
      effortOptions: ["low", "medium", "high"],
      catalog: {
        fetchedAt: "2026-09-01T00:06:00.000Z",
        models: [
          {
            id: "github-copilot/claude-fable-5.1",
            provider: "github-copilot",
            name: "Claude Fable 5.1",
            reasoning: true,
            contextTokens: 200000,
            variants: ["low", "medium", "high"],
          },
        ],
      },
    },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("auth sources API client", () => {
  it("reads the aggregate with the session cookie", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(overview));
    await expect(fetchAuthSources()).resolves.toEqual(overview);
    expect(fetchMock).toHaveBeenCalledWith("/api/auth-sources", { credentials: "same-origin" });
  });
});

describe("task detail auth source line (D4)", () => {
  it("names the upstream and its pinned model", () => {
    expect(authSourceLabel({ actual: "copilot", model: "claude-sonnet-4.5" }))
      .toBe("GitHub Copilot（claude-sonnet-4.5）");
    expect(authSourceLabel({ actual: "custom", model: "reasoning-model" }))
      .toBe("自定义 Provider（reasoning-model）");
    expect(authSourceLabel({ actual: "custom", gateway: "codex-apikey" })).toBe("Codex API Key（OpenAI 网关）");
    expect(authSourceLabel({ actual: "custom", gateway: "gemini-apikey" })).toBe("Gemini API Key（Google 网关）");
    expect(authSourceLabel({ actual: "custom", gateway: "agy-native-oauth", model: "agy-default" })).toBe("Antigravity · Google 账号登录");
    expect(authSourceLabel({ actual: "custom", gateway: "agy-native-oauth", model: "selected" }, "en")).toBe("Antigravity · Google sign-in (selected)");
    expect(authSourceLabel({ actual: "default", nativeMethod: "apiKey" })).toBe("原生凭证（API Key）");
    expect(authSourceLabel({ actual: "default" })).toBe("原生凭证");
  });

  it("spells out a degradation instead of only showing the effective provider", () => {
    expect(authSourceLabel({
      actual: "default",
      requested: "copilot",
      degradedReason: "copilot_not_connected",
      nativeMethod: "apiKey",
    })).toBe("GitHub Copilot → 原生凭证（降级：未连接）");
    expect(authSourceLabel({
      actual: "default",
      requested: "copilot",
      degradedReason: "proxy_token_unavailable",
    })).toBe("GitHub Copilot → 原生凭证（降级：代理令牌不可用）");
    // A revoked GitHub token is its own reason: the account still looks
    // connected, so 「未连接」 would send the operator down the wrong path.
    expect(authSourceLabel({
      actual: "default",
      requested: "copilot",
      degradedReason: "copilot_token_invalid",
    })).toBe("GitHub Copilot → 原生凭证（降级：GitHub 令牌失效）");
  });
});

describe("task detail credential attribution fact (#82)", () => {
  const base = { actual: "default", ownerUsername: "alice", credentialId: "cred-1" } as const;

  it("names the credential and the hierarchy layer it came from", () => {
    expect(credentialAttributionFact({ ...base, label: "团队 Codex", source: "explicit" }))
      .toEqual({ label: "凭证", value: "团队 Codex（来自 显式指定）" });
    expect(credentialAttributionFact({ ...base, label: "团队 Codex", source: "project" }))
      .toEqual({ label: "凭证", value: "团队 Codex（来自 项目）" });
    expect(credentialAttributionFact({ ...base, label: "团队 Codex", source: "group" }))
      .toEqual({ label: "凭证", value: "团队 Codex（来自 群组）" });
    expect(credentialAttributionFact({ ...base, label: "团队 Codex", source: "system" }))
      .toEqual({ label: "凭证", value: "团队 Codex（来自 系统）" });
  });

  it("renders the label and layer without an owner", () => {
    // The owner is deliberately absent from the fact: rendering it would
    // @-mention / broadcast who bound the credential. The label alone
    // identifies the credential.
    const fact = credentialAttributionFact({ actual: "default", label: "团队 Codex", source: "project" });
    expect(fact).toEqual({ label: "凭证", value: "团队 Codex（来自 项目）" });
  });

  it("renders nothing for a task stamped before the attribution existed", () => {
    // Today's records: the detail page must look exactly as it does now.
    expect(credentialAttributionFact(undefined)).toBeNull();
    expect(credentialAttributionFact({ actual: "copilot", model: "claude-sonnet-4.5" })).toBeNull();
    // Half an attribution has nothing to show: a label without a layer (or
    // the reverse) renders nothing rather than 「来自 undefined」.
    expect(credentialAttributionFact({ ...base, source: "project" })).toBeNull();
    expect(credentialAttributionFact({ ...base, label: "团队 Codex" })).toBeNull();
  });

  it("shows attribution for opencode too, unlike the 认证来源 line", () => {
    // Whose credential ran is meaningful for opencode; "原生凭证" is not.
    expect(summarySource).toContain("credentialAttributionFact(task.authSource, locale)");
    expect(summarySource.match(/task\.agent !== "opencode"/g)).toHaveLength(1);
  });

  it("translates the source while preserving credential labels and the requested and actual model IDs", () => {
    const authSource = { actual: "default", label: "团队 Codex", source: "project", model: "requested-v1",
      preference: { model: { source: "group", ref: "demo/frontend", value: "requested-v1" } } } as const;
    expect(credentialAttributionFact(authSource, "en")).toEqual({ label: "Credential", value: "团队 Codex (project)" });
    expect(modelFactFor({ agent: "codex", authSource }, ["actual-v2"], "en")).toEqual({
      label: "Model", value: "Requested requested-v1 (group demo/frontend) → Actual actual-v2",
    });
  });
});

describe("task detail run preference facts (#82 P1b-6)", () => {
  const preference = {
    model: { value: "row-model", source: "project" },
    effort: { value: "high", source: "group", ref: "demo/frontend" },
  } as const;

  it("names every preference layer in Chinese", () => {
    expect(preferenceSourceLabel("explicit")).toBe("显式指定");
    expect(preferenceSourceLabel("project")).toBe("项目");
    expect(preferenceSourceLabel("group")).toBe("群组");
    expect(preferenceSourceLabel("user")).toBe("个人");
    expect(preferenceSourceLabel("system")).toBe("系统");
    expect(preferenceSourceLabel("deployment")).toBe("部署默认");
  });

  it("shows the group path but not a project id or a user id", () => {
    expect(preferenceOriginSuffix({ value: "m", source: "group", ref: "demo/frontend" })).toBe("（来自 群组 demo/frontend）");
    expect(preferenceOriginSuffix({ value: "m", source: "group" })).toBe("（来自 群组）");
    // A project id and a GitLab uid say nothing to whoever reads the task.
    expect(preferenceOriginSuffix({ value: "m", source: "project", ref: "123" })).toBe("（来自 项目）");
    expect(preferenceOriginSuffix({ value: "m", source: "user", ref: "7" })).toBe("（来自 个人）");
    expect(preferenceOriginSuffix({ value: "m", source: "system" })).toBe("（来自 系统）");
    // Neither of these is a layer an operator configured.
    expect(preferenceOriginSuffix({ value: "m", source: "explicit" })).toBe("");
    expect(preferenceOriginSuffix({ value: "m", source: "deployment" })).toBe("");
    expect(preferenceOriginSuffix(undefined)).toBe("");
  });

  it("appends the winning layer to the model fact without disturbing today's rendering", () => {
    expect(modelFactFor({ agent: "codex", authSource: { actual: "default", model: "row-model", preference } }, []))
      .toEqual({ label: "模型", value: "row-model（来自 项目）（启动时指定，日志未上报实际模型）" });
    expect(modelFactFor({ agent: "codex", authSource: { actual: "default", model: "row-model", preference } }, ["row-model"]))
      .toEqual({ label: "模型", value: "row-model（来自 项目）" });
    expect(modelFactFor({ agent: "codex", authSource: { actual: "default", model: "row-model", preference } }, ["gpt-5.4"]))
      .toEqual({ label: "模型", value: "请求 row-model（来自 项目） → 实际 gpt-5.4" });
    // A task with no preference record renders exactly as it does today.
    expect(modelFactFor({ agent: "codex", authSource: { actual: "default", model: "row-model" } }, ["row-model"]))
      .toEqual({ label: "模型", value: "row-model" });
  });

  it("shows the reasoning effort only when a layer actually supplied it", () => {
    expect(effortFact({ agent: "codex", authSource: { actual: "default", preference } }))
      .toEqual({ label: "推理强度", value: "high（来自 群组 demo/frontend）" });
    expect(effortFact({ agent: "codex", authSource: { actual: "default", preference: { model: preference.model } } }))
      .toBeNull();
    expect(effortFact({ agent: "codex", authSource: { actual: "default" } })).toBeNull();
    expect(effortFact({ agent: "codex" })).toBeNull();
  });

  it("does not show a reasoning effort for opencode at all", () => {
    // The runner strips --variant from an interactive attach, so the value is
    // only half true; the row is dropped rather than qualified.
    expect(effortFact({ agent: "opencode", authSource: { actual: "default", preference } })).toBeNull();
    for (const agent of ["codex", "claude"] as const) {
      expect(effortFact({ agent, authSource: { actual: "default", preference } })?.value)
        .toBe("high（来自 群组 demo/frontend）");
    }
  });

  it("explains that a deployment applying no layered preference ignored the saved config", () => {
    expect(preferenceDisabledFact({ authSource: { actual: "default", preferenceDisabled: true } }))
      .toEqual({ label: "运行偏好", value: "当前部署未启用分层偏好，项目/群组配置暂不生效" });
    // A run that DID resolve from a layer needs no explanation, and neither
    // does an enforce deployment or a task with no launch record at all.
    expect(preferenceDisabledFact({ authSource: { actual: "default", preferenceDisabled: true, preference } }))
      .toBeNull();
    expect(preferenceDisabledFact({ authSource: { actual: "default" } })).toBeNull();
    expect(preferenceDisabledFact({})).toBeNull();
  });

  it("always shows the agent, including for tasks with no preference record", () => {
    expect(agentFact({ agent: "codex" })).toEqual({ label: "Agent", value: "codex" });
    expect(agentFact({ agent: "opencode" })).toEqual({ label: "Agent", value: "opencode" });
  });

  it("groups the three run facts together and drops the duplicate branch-strip agent", () => {
    const order = ["agentFact(task)", "modelFact,", "effortFact(task, locale)"]
      .map((needle) => summarySource.indexOf(needle));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order]).toEqual([...order].sort((a, b) => a - b));
    // The agent moved out of the branch strip; showing it twice on one screen
    // was the reason for the move.
    const branchStrip = summarySource.slice(
      summarySource.indexOf('className="branch-strip"'),
      summarySource.indexOf('className="task-link-row"'),
    );
    expect(branchStrip).not.toContain("task.agent");
    // The agent is not a preference layer (P1b-3 D6a): nothing may read one.
    expect(summarySource).not.toContain("preference.agent");
    expect(summarySource).not.toContain("preference?.agent");
  });
});

describe("settings view source contract", () => {
  it("reads only the unified resource, never the superseded ones", () => {
    expect(settingsShellSource).toContain("fetchAuthSources");
    // The old two-section wiring must be gone, or a stale card could disagree
    // with the unified one on the same screen.
    expect(settingsShellSource).not.toContain("fetchAgentAuthStatuses");
    expect(settingsShellSource).not.toContain("fetchProviders");
    expect(settingsShellSource).not.toContain("updateProviderSelection");
  });

  it("renders both settings groups with the agreed headings", () => {
    expect(personalPageSource).toContain("个人设置");
    expect(personalPageSource).toContain("本地偏好保存在当前浏览器。");
    expect(personalPageSource).toContain("export function PersonalCredentialsPage()");
    expect(systemPageSource).toContain("部署级操作");
    expect(systemPageSource).toContain("AGENT_AUTH_MANAGER_USERS");
    expect(systemPageSource).toContain("项目和群组可以覆盖部署级路由");
    expect(systemPageSource).toContain("解绑可能会停止相关容器和任务");
    // Deployment-level order: Runner 状态 → Runner 凭证路由 → 部署变量.
    expect(systemPageSource.indexOf("<h3>Runner 状态</h3>"))
      .toBeLessThan(systemPageSource.indexOf("<h3>Runner 凭证路由</h3>"));
    expect(systemPageSource.indexOf("<h3>Runner 凭证路由</h3>"))
      .toBeLessThan(systemPageSource.indexOf("<h3>部署变量</h3>"));
  });

  it("shows an em dash in a runner row with no auth-source entry", () => {
    // opencode has no provider support, so RunnerSection finds no entry for
    // it; the row must read "—" rather than crash or imply 未配置.
    expect(settingsSource).toContain("<span className=\"runner-v-empty\">—</span>");
  });

  it("shows credential state in its own column", () => {
    expect(settingsSource).toContain("<th scope=\"col\">凭证状态</th>");
    expect(settingsSource).toContain("· Copilot");
  });

  it("shows requested vs served model, tolerating Copilot's id respelling", () => {
    const copilot = { agent: "claude" as const, authSource: { actual: "copilot" as const, model: "claude-fable-5.1" } };
    // Copilot echoes the dash form of the same id: not a mismatch.
    expect(modelFactFor(copilot, ["claude-fable-5.1", "claude-fable-5-1"])).toEqual({ label: "模型", value: "claude-fable-5.1" });
    // The native Anthropic route resolves an alias to its dated snapshot.
    expect(modelFactFor({ agent: "claude", authSource: { actual: "default", model: "claude-opus-4-6" } }, ["claude-opus-4-6-20260205"]))
      .toEqual({ label: "模型", value: "claude-opus-4-6" });
    // Claude Code's bare family alias resolves to a full id.
    expect(modelFactFor({ agent: "claude", authSource: { actual: "default", model: "opus" } }, ["claude-opus-4-6"]))
      .toEqual({ label: "模型", value: "opus" });
    // A genuinely different model served is the thing worth flagging — and the
    // request's own echo (init.model) stays out of the "实际" column.
    expect(modelFactFor(copilot, ["claude-fable-5.1", "claude-sonnet-4.5"])).toEqual({ label: "模型", value: "请求 claude-fable-5.1 → 实际 claude-sonnet-4.5" });
    expect(modelFactFor({ agent: "claude", authSource: { actual: "default", model: "opus" } }, ["claude-sonnet-4-6"]))
      .toEqual({ label: "模型", value: "请求 opus → 实际 claude-sonnet-4-6" });
    // opencode logs carry no model: say so instead of implying confirmation.
    expect(modelFactFor({ agent: "opencode", authSource: { actual: "default", model: "github-copilot/claude-fable-5.1" } }, []))
      .toEqual({ label: "模型", value: "github-copilot/claude-fable-5.1（启动时指定，日志未上报实际模型）" });
    expect(modelFactFor({ agent: "codex", authSource: { actual: "default" } }, ["gpt-5.4"])).toEqual({ label: "模型", value: "gpt-5.4" });
    expect(modelFactFor({ agent: "codex" }, [])).toBeNull();
  });

  it("adds the auth source fact to the task summary", () => {
    expect(summarySource).toContain("认证来源");
    expect(summarySource).toContain("task.authSource");
  });

  it("styles every class the settings pages and runner card render", () => {
    for (const selector of [
      ".set-group",
      ".set-group-head",
      ".auth-badge",
      ".auth-impact-list",
    ]) {
      expect(cssSource).toContain(`${selector} `);
    }
  });
});

describe("non-manager overview shape (#82)", () => {
  /** Exactly what the server sends when `operatorDetail: false`. */
  const nonManagerOverview: AuthSourcesOverview = {
    ...overview,
    readOnly: true,
    copilot: (({ catalogError: _catalogError, ...rest }) => rest)({ ...overview.copilot }),
    agents: overview.agents.map((entry) =>
      entry.verified ? { ...entry, verified: (({ message: _message, ...rest }) => rest)(entry.verified) } : entry),
  };

  it("keeps every field the card renders from", () => {
    for (const entry of nonManagerOverview.agents) {
      expect(entry).toHaveProperty("agent");
      expect(entry).toHaveProperty("source");
      expect(entry).toHaveProperty("configured");
      expect(entry).toHaveProperty("nativeConfigured");
      expect(entry).toHaveProperty("effortOptions");
      // The badge reads `verified.ok`, so the object itself must survive.
      if (overview.agents.find((item) => item.agent === entry.agent)!.verified) {
        expect(entry.verified).not.toBeNull();
        expect(entry.verified).toHaveProperty("ok");
        expect(entry.verified).toHaveProperty("code");
        expect(entry.verified).not.toHaveProperty("message");
      }
    }
    expect(nonManagerOverview.copilot).not.toHaveProperty("catalogError");
    expect(nonManagerOverview.copilot.connected).toBe(true);
  });

  it("produces no 'undefined' text for a task-summary label built from it", () => {
    for (const entry of nonManagerOverview.agents) {
      const label = authSourceLabel({
        actual: entry.source === "copilot" ? "copilot" : "default",
        ...(entry.nativeMethod ? { nativeMethod: entry.nativeMethod } : {}),
      });
      expect(label).not.toContain("undefined");
    }
  });
});
