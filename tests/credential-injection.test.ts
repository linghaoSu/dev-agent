import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import {
  assertCredentialScopeConfig,
  assertInjectionUnderEnforce,
  MissingCredentialInjectionError,
  resolveCredentialInjection,
  type CredentialInjection,
} from "../apps/server/src/credential-injection.ts";

const baseConfig = {
  credentialsRoot: "/srv/credentials",
  credentialsRootHost: "/opt/fe-agent/credentials",
} as unknown as AppConfig;

const injection: CredentialInjection = {
  credentialId: "cred-1",
  agent: "claude",
  method: "oauth",
  hostDir: "/opt/fe-agent/credentials/cred-1",
};

describe("assertInjectionUnderEnforce", () => {
  it("throws with cause no-credential when nothing was resolved", () => {
    try {
      assertInjectionUnderEnforce(undefined);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(MissingCredentialInjectionError);
      expect((error as MissingCredentialInjectionError).reason).toBe("no-credential");
    }
  });

  it("names CREDENTIALS_ROOT_HOST when a native credential has no host dir", () => {
    try {
      assertInjectionUnderEnforce({ ...injection, hostDir: undefined });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect((error as MissingCredentialInjectionError).reason).toBe("root-host-unset");
      expect((error as Error).message).toContain("CREDENTIALS_ROOT_HOST");
    }
  });

  it("accepts a copilot injection without a host dir on the copilot route", () => {
    const copilot: CredentialInjection = { credentialId: "cred-2", agent: "claude", method: "copilot" };
    expect(() => assertInjectionUnderEnforce(copilot)).not.toThrow();
    expect(() => assertInjectionUnderEnforce(copilot, "copilot")).not.toThrow();
  });

  it("rejects a copilot credential when the launch actually took the native route", () => {
    const copilot: CredentialInjection = { credentialId: "cred-2", agent: "claude", method: "copilot" };
    try {
      assertInjectionUnderEnforce(copilot, "default");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect((error as MissingCredentialInjectionError).reason).toBe("copilot-on-native-route");
      expect((error as Error).message).toContain("Copilot 代理");
    }
  });

  it("keeps deployment details out of the user-facing message", () => {
    const cases: Array<[CredentialInjection | undefined, string | undefined]> = [
      [undefined, undefined],
      [{ ...injection, hostDir: undefined }, "default"],
      [{ credentialId: "cred-2", agent: "claude", method: "copilot" }, "default"],
    ];
    for (const [candidate, provider] of cases) {
      try {
        assertInjectionUnderEnforce(candidate, provider);
        expect.unreachable("should have thrown");
      } catch (error) {
        const userMessage = (error as MissingCredentialInjectionError).userMessage;
        expect(userMessage).toContain("未找到可用凭证");
        expect(userMessage).not.toContain("CREDENTIAL_SCOPE_MODE");
        expect(userMessage).not.toContain("CREDENTIALS_ROOT_HOST");
        expect(userMessage).not.toContain("provider=");
      }
    }
  });
});

describe("assertCredentialScopeConfig", () => {
  it("rejects enforce without CREDENTIALS_ROOT_HOST", () => {
    expect(() => assertCredentialScopeConfig({}))
      .toThrow(/CREDENTIALS_ROOT_HOST/);
    expect(() => assertCredentialScopeConfig({
      credentialsRootHost: "/opt/fe-agent/credentials",
    })).not.toThrow();
  });
});

describe("resolveCredentialInjection", () => {
  it("short-circuits without hitting the store when there is no credential id", async () => {
    const getCredential = vi.fn();
    await expect(resolveCredentialInjection({
      config: baseConfig,
      agent: "claude",
      credentialId: undefined,
      getCredential,
    })).resolves.toBeUndefined();
    expect(getCredential).not.toHaveBeenCalled();
  });

  it("returns undefined when the credential row is gone", async () => {
    await expect(resolveCredentialInjection({
      config: baseConfig,
      agent: "claude",
      credentialId: "cred-1",
      getCredential: async () => undefined,
    })).resolves.toBeUndefined();
  });

  it("falls back to the credential id when storageDir was never backfilled", async () => {
    const resolved = await resolveCredentialInjection({
      config: baseConfig,
      agent: "claude",
      credentialId: "cred-1",
      getCredential: async () => ({ method: "oauth" }),
    });
    expect(resolved).toEqual({
      credentialId: "cred-1",
      agent: "claude",
      method: "oauth",
      hostDir: "/opt/fe-agent/credentials/cred-1",
      serverDir: "/srv/credentials/cred-1",
    });
  });

  it("keeps the id and method when CREDENTIALS_ROOT_HOST is unset", async () => {
    const resolved = await resolveCredentialInjection({
      config: { credentialsRoot: "/srv/credentials" } as unknown as AppConfig,
      agent: "codex",
      credentialId: "cred-1",
      getCredential: async () => ({ method: "apikey", storageDir: "dir-1" }),
    });
    expect(resolved?.credentialId).toBe("cred-1");
    expect(resolved?.method).toBe("apikey");
    expect(resolved?.hostDir).toBeUndefined();
  });

  it("gives a copilot credential no directories at all", async () => {
    const resolved = await resolveCredentialInjection({
      config: baseConfig,
      agent: "claude",
      credentialId: "cred-2",
      getCredential: async () => ({ method: "copilot" }),
    });
    expect(resolved).toEqual({ credentialId: "cred-2", agent: "claude", method: "copilot" });
  });

  it("lets a store failure escape instead of reporting no credential", async () => {
    await expect(resolveCredentialInjection({
      config: baseConfig,
      agent: "claude",
      credentialId: "cred-1",
      getCredential: async () => {
        throw new Error("db down");
      },
    })).rejects.toThrow("db down");
  });
});
