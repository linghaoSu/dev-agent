import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  providerLaunchForAgent,
  providerLaunchForResolved,
  copilotModelSlotsForAgent,
  setCopilotModelSelection,
  CopilotRouteUnavailableError,
  UnroutableCredentialError,
  type ProviderConfigInput,
} from "../apps/server/src/provider-config.ts";
import { seedProviderSelection } from "./helpers/provider-selection.ts";

/**
 * P3-4：enforce 下的路由入口。它与 providerLaunchForAgent 的唯一差别是
 * `resolved` 从哪来——凭证行的 method，而不是 providers.json。这里的每条用例
 * 都在证明那个文件对这条路径没有影响力。
 */

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "provider-launch-resolved-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function configInput(overrides: Partial<ProviderConfigInput> = {}): ProviderConfigInput {
  return {
    providerAuthDir: path.join(workDir, "providers"),
    proxyBaseUrl: "http://server.internal:8787",
    proxyToken: "proxy-token-1",
    ...overrides,
  };
}

/**
 * providers.json 写成指定内容。enforce 路径不该读它，所以多数用例把它写成与
 * 期望路由相反的值——路由若受影响，断言立刻红。
 */
async function writeSelection(input: ProviderConfigInput, agent: "codex" | "claude", provider: "copilot" | "default") {
  await seedProviderSelection(input, agent, provider);
}

/** legacy 的文件门要求先「连接」GitHub 账号；enforce 路径不该需要它。 */
async function connectCopilot(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "github-copilot.json"),
    JSON.stringify({ githubToken: "gh-token", login: "octocat", connectedAt: new Date().toISOString() }),
    "utf8",
  );
}

describe("providerLaunchForResolved", () => {
  it.each(["codex", "claude"] as const)("rejects an empty Copilot catalog for %s, including suggested defaults", async (agent) => {
    for (const modelMapping of [undefined, { [agent === "codex" ? "model" : "ANTHROPIC_MODEL"]: "chosen-model" }]) {
      await expect(providerLaunchForResolved(configInput({ copilotCatalog: async () => [] }), {
        credentialId: "cred_1", method: "copilot", agent, modelMapping,
      })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("没有可用的聊天模型") });
    }
  });

  it.each(["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL"])(
    "validates the Claude %s slot before launching, even when the primary model is available",
    async (slot) => {
      const catalog = ["claude-sonnet-4.5", "claude-haiku-4.5", "claude-opus-4.5"].map(id => ({ id }));
      await expect(providerLaunchForResolved(configInput({ copilotCatalog: async () => catalog }), {
        credentialId: "cred_1", method: "copilot", agent: "claude",
        modelMapping: { [slot]: "unavailable-slot-model" },
      })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("unavailable-slot-model") });
    },
  );

  it.each(["codex", "claude"] as const)("keeps %s launch available when the Copilot catalog cannot be read", async (agent) => {
    await expect(providerLaunchForResolved(configInput({ copilotCatalog: async () => undefined }), {
      credentialId: "cred_1", method: "copilot", agent,
    })).resolves.toMatchObject({ resolved: { provider: "copilot" } });
  });

  it("method=copilot + claude 路由到代理，且不产出 degradedReason", async () => {
    const input = configInput();

    const launch = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "copilot",
      agent: "claude",
    });

    expect(launch.resolved.provider).toBe("copilot");
    expect(launch.resolved).not.toHaveProperty("degradedReason");
    expect(launch.injection.env.ANTHROPIC_BASE_URL).toBe("http://server.internal:8787/proxy/copilot");
    expect(launch.injection.env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-token-1");
  });

  it("method=copilot + codex 路由到代理 provider 并带 OPENAI_API_KEY", async () => {
    const input = configInput();

    const launch = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "copilot",
      agent: "codex",
    });

    expect(launch.resolved.provider).toBe("copilot");
    expect(launch.injection.env.OPENAI_API_KEY).toBe("proxy-token-1");
    expect(launch.injection.codexConfigOverrides.join("\n")).toContain("/proxy/copilot");
    expect(launch.injection.codexConfigOverrides).toContain("model_providers.ci_agent_copilot.env_key=OPENAI_API_KEY");
    expect(launch.injection.codexConfigOverrides).toContain("model_providers.ci_agent_copilot.requires_openai_auth=false");
  });

  it("uses the winning runner binding's model mapping instead of the deployment mapping", async () => {
    const input = configInput();
    await seedProviderSelection(input, "codex", "copilot");
    await setCopilotModelSelection(input, "codex", { model: "gpt-4" });

    const launch = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "copilot",
      agent: "codex",
      modelMapping: { model: "gpt-5.1" },
    });

    expect(launch.injection.codexConfigOverrides).toContain("model=gpt-5.1");
    expect(launch.model).toBe("gpt-5.1");
  });

  it.each(["codex", "claude"] as const)("keeps new/reset %s binding defaults independent of old deployment mappings", async (agent) => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, agent, "copilot");
    const slots = copilotModelSlotsForAgent(agent, {});
    await setCopilotModelSelection(input, agent, Object.fromEntries(slots.map((slot) => [slot.key, "old-deployment-model"])));
    for (const modelMapping of [undefined, {}, { [slots[0]!.key]: "chosen-model" }]) {
      const launch = await providerLaunchForResolved(input, {
        credentialId: "cred_1", method: "copilot", agent,
        ...(modelMapping ? { modelMapping } : {}),
      });
      expect(launch.model).toBe(modelMapping?.[slots[0]!.key] ?? slots[0]!.defaultModel);
      expect(JSON.stringify(launch.injection)).not.toContain("old-deployment-model");
      if (agent === "claude") {
        expect(launch.injection.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(slots.find((slot) => slot.key === "ANTHROPIC_DEFAULT_HAIKU_MODEL")!.defaultModel);
      }
    }
    // Existing legacy file-based launches retain their mapping contract.
    expect((await providerLaunchForAgent(input, agent)).model).toBe("old-deployment-model");
  });

  it("providers.json 写着 default 时 method=copilot 仍走代理（不读该文件）", async () => {
    const input = configInput();
    await writeSelection(input, "codex", "default");

    const launch = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "copilot",
      agent: "codex",
    });

    expect(launch.resolved.provider).toBe("copilot");
  });

  it("providers.json 写着 copilot 时 method=oauth 仍走原生，无代理 env（不读该文件）", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    await writeSelection(input, "codex", "copilot");

    const launch = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "oauth",
      agent: "codex",
    });

    expect(launch.resolved).toEqual({ provider: "default" });
    expect(launch.injection.env.OPENAI_API_KEY).toBeUndefined();
    expect(launch.injection.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("method=apikey 同样走原生", async () => {
    const launch = await providerLaunchForResolved(configInput(), {
      credentialId: "cred_1",
      method: "apikey",
      agent: "claude",
    });

    expect(launch.resolved).toEqual({ provider: "default" });
    expect(launch.injection.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("opencode × copilot 抛 UnroutableCredentialError 而不是降级", async () => {
    // 解析层的候选过滤让 copilot 行匹配任意 agent，所以「system 绑了一条 copilot
    // 行 + 一个 opencode 任务」是运维配得出来的状态。静默改路由正是本任务要消灭的。
    const error = await providerLaunchForResolved(configInput(), {
      credentialId: "cred_1",
      method: "copilot",
      agent: "opencode",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnroutableCredentialError);
    // message 带凭证 id，只进 addLog 与审计；userMessage 才允许外泄给 MR，
    // 且要给出可操作的处置而不是把配置问题说成内部 bug。
    expect((error as UnroutableCredentialError).message).toContain("cred_1");
    expect((error as UnroutableCredentialError).userMessage).not.toContain("cred_1");
    expect((error as UnroutableCredentialError).userMessage).toContain("绑定原生凭证");
  });

  it("providers.json 内容损坏时启动不受影响", async () => {
    const input = configInput();
    await mkdir(input.providerAuthDir!, { recursive: true });
    await writeFile(path.join(input.providerAuthDir!, "providers.json"), "{not json", "utf8");

    // legacy 路径在这里 503（无 per-launch 覆盖时它必须读该文件）；
    // enforce 路径根本不读它。
    await expect(providerLaunchForAgent(input, "codex"))
      .rejects.toMatchObject({ statusCode: 503 });
    const launch = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "oauth",
      agent: "codex",
    });

    expect(launch.resolved).toEqual({ provider: "default" });
  });

  it("proxyToken 缺失时抛 CopilotRouteUnavailableError，绝不把 undefined 注进 env", async () => {
    const input = configInput({ proxyToken: undefined });

    const error = await providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "copilot",
      agent: "claude",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CopilotRouteUnavailableError);
    // 部署内部的配置项名字不该贴到 MR 上。
    expect((error as CopilotRouteUnavailableError).message).toContain("PROVIDER_AUTH_DIR");
    expect((error as CopilotRouteUnavailableError).userMessage).not.toContain("PROVIDER_AUTH_DIR");
  });

  it("codex 上 proxyToken 缺失同样抛错，OPENAI_API_KEY 不产出", async () => {
    const input = configInput({ proxyToken: undefined });

    await expect(providerLaunchForResolved(input, {
      credentialId: "cred_1",
      method: "copilot",
      agent: "codex",
    })).rejects.toBeInstanceOf(CopilotRouteUnavailableError);
  });
});

describe("providerLaunchForAgent（legacy 回归锁）", () => {
  it("请求 copilot 但 proxyToken 缺失时仍降级为原生并记 degradedReason", async () => {
    // 新增的 throw 在 legacy 下不可达：resolveProviderForLaunch 已先行拦截并降级。
    const launch = await providerLaunchForAgent(
      configInput({ proxyToken: undefined }),
      "codex",
      { provider: "copilot" },
    );

    expect(launch.resolved).toEqual({
      provider: "default",
      requested: "copilot",
      degradedReason: "proxy_token_unavailable",
    });
  });

  it("未连接 GitHub 账号时请求 copilot 仍降级，文件门原样保留", async () => {
    const launch = await providerLaunchForAgent(configInput(), "claude", { provider: "copilot" });

    expect(launch.resolved).toMatchObject({ provider: "default", degradedReason: "copilot_not_connected" });
  });

  it("enforce 路径不受文件门约束：未连接账号也能按凭证行走 copilot", async () => {
    // 凭证行本身就是「已连接」的证据，legacy 的 copilotCredentialExists 文件门
    // 在这条路径上整体退役。
    const launch = await providerLaunchForResolved(configInput(), {
      credentialId: "cred_1",
      method: "copilot",
      agent: "claude",
    });

    expect(launch.resolved.provider).toBe("copilot");
  });
});
