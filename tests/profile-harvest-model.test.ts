import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { launchPreferenceFromTask, providerLaunchForAgent, type ProviderConfigInput } from "../apps/server/src/provider-config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/** project-profile-design §2.2.2: the harvest's `modelOverride.model` is the model the runner gets. */

let workDir: string;
beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "profile-harvest-model-"));
});
afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const input = (): ProviderConfigInput => ({ providerAuthDir: path.join(workDir, "providers"), proxyBaseUrl: "http://server.internal:8787" });
const project = { id: 2048, pathWithNamespace: "fe/app" };

describe("harvest model override", () => {
  it("injects the overriding model into a codex launch", async () => {
    const preference = launchPreferenceFromTask(new InMemoryStore(), {
      project,
      trigger: "PROFILE_HARVEST",
      payload: { providerRequest: { model: "gpt-harvest-mini" } },
    });
    expect(preference.explicitModel).toBe("gpt-harvest-mini");

    const launch = await providerLaunchForAgent(input(), "codex", undefined, preference);

    expect(launch.model).toBe("gpt-harvest-mini");
    expect(launch.injection.codexConfigOverrides).toContain("model=gpt-harvest-mini");
  });

  it("injects it into a claude launch too", async () => {
    const preference = launchPreferenceFromTask(new InMemoryStore(), {
      project,
      trigger: "PROFILE_HARVEST",
      payload: { providerRequest: { model: "claude-haiku-harvest" } },
    });
    const launch = await providerLaunchForAgent(input(), "claude", undefined, preference);
    expect(launch.model).toBe("claude-haiku-harvest");
    expect(JSON.stringify(launch.injection)).toContain("claude-haiku-harvest");
  });

  it("leaves other triggers' payloads alone", () => {
    const preference = launchPreferenceFromTask(new InMemoryStore(), {
      project,
      trigger: "MR_ASSIGNED_REVIEW",
      payload: { providerRequest: { model: "x" } },
    });
    expect(preference.explicitModel).toBeUndefined();
  });
});
