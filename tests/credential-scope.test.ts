import { describe, expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import type { CredentialAuditRecord } from "../apps/server/src/credential-scope.ts";
import type { CreateAuditEventInput } from "../apps/server/src/store.ts";

describe("credential scope", () => {
  // CREDENTIAL_SCOPE_MODE 已移除：残留值（包括 legacy）被静默忽略，不再启动失败。
  it("ignores a leftover CREDENTIAL_SCOPE_MODE, including legacy", () => {
    for (const value of ["legacy", "shadow", "enforce", "foo"]) {
      const config = loadConfig({ CREDENTIAL_SCOPE_MODE: value });
      expect(config).not.toHaveProperty("credentialScopeMode");
    }
  });

  // 形状自证：CredentialAuditRecord 必须能直接喂给 store.createAuditEvent。
  // store.ts 的 AuditEvent 一旦改形状，这里立刻 typecheck 红，而不是等 P2-3 才发现。
  it("keeps CredentialAuditRecord assignable to store.CreateAuditEventInput", () => {
    const record: CredentialAuditRecord = {
      action: "credential_denied",
      source: "system",
      result: "no credential bound",
      projectId: 42,
      credentialId: "cred-1",
      ownerUsername: "alice",
    };
    const input: CreateAuditEventInput = record;
    expect(input.source).toBe("system");
    expect(input.projectId).toBe(42);
  });
});
