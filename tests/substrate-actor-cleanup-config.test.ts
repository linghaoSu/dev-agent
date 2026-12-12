import { describe, expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { parseSubstrateCleanupConfig } from "../apps/server/src/runtime/substrate/actor-reaper.ts";

describe("Substrate Actor cleanup opt-in", () => {
  it("loads only the private configuration path and leaves task routing on its existing backend", () => {
    const baseline = loadConfig({});
    expect(baseline.substrateActorCleanupConfigFile).toBeUndefined();
    const enabled = loadConfig({ SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: "/run/secrets/substrate-cleanup.json" });
    expect(enabled.substrateActorCleanupConfigFile).toBe("/run/secrets/substrate-cleanup.json");
    expect(enabled.runnerBackend).toBe(baseline.runnerBackend);
  });

  it("accepts TLS credentials from configured files and rejects plaintext or embedded credentials", () => {
    const config = { address: "substrate.example.test:443", atespace: "ci", tokenFile: "/run/secrets/token" };
    expect(parseSubstrateCleanupConfig(config)).toEqual(config);
    expect(() => parseSubstrateCleanupConfig({ ...config, insecure: true })).toThrow("Invalid Substrate Actor cleanup configuration");
    expect(() => parseSubstrateCleanupConfig({ ...config, address: "https://private@server.test:443" })).toThrow();
    expect(() => parseSubstrateCleanupConfig({ ...config, tokenFile: undefined })).toThrow();
  });
});
