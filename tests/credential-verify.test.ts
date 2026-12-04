import { describe, expect, it, vi } from "vitest";

import { MIGRATED_COPILOT_LABEL } from "../apps/server/src/credential-migration.ts";
import {
  CredentialProbeRefusedError,
  clearCredentialVerification,
  isDeploymentLevelCopilotRow,
  runCredentialAuthProbe,
  verificationTextFor,
} from "../apps/server/src/credential-verify.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC } from "../apps/server/src/credential-system-fallback.ts";
import type { ProbeResult } from "../apps/server/src/auth-sources.ts";

const AT = new Date("2026-09-10T12:00:00.000Z");

async function seed(
  store: InMemoryStore,
  patch: Partial<AgentCredentialRecord> = {},
): Promise<AgentCredentialRecord> {
  return store.createCredential({
    agent: "codex",
    method: "oauth",
    label: "my codex",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    storageDir: "cred1",
    ...patch,
  } as never);
}

function deps(
  store: InMemoryStore,
  overrides: Partial<Parameters<typeof runCredentialAuthProbe>[1]> = {},
) {
  return {
    store,
    probeNative: vi.fn(async (): Promise<ProbeResult> => ({ ok: true, code: "ok" })),
    probeCopilot: vi.fn(async (): Promise<ProbeResult> => ({ ok: true, code: "ok" })),
    fingerprint: vi.fn(async () => "fp-1"),
    now: () => AT,
    ...overrides,
  };
}

describe("credential verification", () => {
  it.each([true, false])("only re-enables a stopped backend credential after a passing probe (%s)", async (ok) => {
    const store = new InMemoryStore();
    const credential = await seed(store, { disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, fingerprint: "fp-1" });
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      probeNative: vi.fn(async () => ({ ok, code: ok ? "ok" as const : "exit_nonzero" as const })),
    }));
    expect(outcome.persisted).toBe(true);
    const after = await store.getCredential(credential.id);
    expect(after?.verifiedOk).toBe(ok);
    expect(after?.disabledReason).toBe(ok ? undefined : AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC);
    expect(after?.fingerprint).toBe("fp-1");
  });

  it("keeps the stopped backend disabled when no runner can probe it", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, fingerprint: "fp-1" });
    await expect(runCredentialAuthProbe(credential, deps(store, {
      probeNative: vi.fn(async () => ({ ok: false, code: "runner_unavailable" as const })),
    }))).rejects.toMatchObject({ refusal: "runner_unavailable" });
    expect(await store.getCredential(credential.id)).toEqual(credential);
  });

  it("does not clear an owner disable that lands after the final row read", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, fingerprint: "fp-1" });
    const update = store.updateCredential.bind(store);
    vi.spyOn(store, "updateCredential").mockImplementation(async (id, patch, expected) => {
      if (expected) await update(id, { disabledReason: "owner_blocked" });
      return update(id, patch, expected);
    });
    const outcome = await runCredentialAuthProbe(credential, deps(store));
    expect(outcome).toMatchObject({ persisted: false, verified: { code: "credential_changed" } });
    expect((await store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");
    expect((await store.getCredential(credential.id))?.verifiedOk).toBeUndefined();
  });

  it("does not use backend-stop recovery for a remote provider credential", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { agent: undefined, method: "copilot", disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC,
      encryptedMaterial: new Uint8Array([1]) });
    const injected = deps(store);
    await expect(runCredentialAuthProbe(credential, injected)).rejects.toMatchObject({ refusal: "disabled" });
    expect(injected.probeCopilot).not.toHaveBeenCalled();
  });

  it("writes a passing verdict and the fingerprint it was taken against", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    const outcome = await runCredentialAuthProbe(credential, deps(store));

    expect(outcome).toMatchObject({ persisted: true, verified: { ok: true, code: "ok", at: AT.toISOString() } });
    expect(outcome.verified.message).toBe("验证通过");
    expect(await store.getCredential(credential.id)).toMatchObject({
      verifiedOk: true,
      verifiedAt: AT.toISOString(),
      verificationCode: "ok",
      fingerprint: "fp-1",
    });
  });

  it("persists a failing verdict too — the credential is intact, upstream rejected it", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      probeNative: vi.fn(async () => ({ ok: false, code: "exit_nonzero" as const })),
    }));

    expect(outcome.persisted).toBe(true);
    expect(await store.getCredential(credential.id)).toMatchObject({
      verifiedOk: false,
      verificationCode: "exit_nonzero",
      fingerprint: "fp-1",
    });
  });

  /**
   * The verdict describes the secret that produced it. If the owner saved a new
   * one while the 60s probe ran, attributing the old verdict to the new key
   * would show 已验证 over an untested credential.
   */
  it("discards the verdict when the directory changed under the probe", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    const before = await store.getCredential(credential.id);
    let sample = 0;
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      fingerprint: vi.fn(async () => `fp-${sample++}`),
    }));

    expect(outcome).toMatchObject({ persisted: false, verified: { ok: false, code: "credential_changed" } });
    const after = await store.getCredential(credential.id);
    expect(after?.verifiedOk).toBe(before?.verifiedOk);
    expect(after?.verifiedAt).toBe(before?.verifiedAt);
    expect(after?.verificationCode).toBe(before?.verificationCode);
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });

  /**
   * The row is the second, independent check: a concurrent save writes the
   * files AND clears the columns, and only one of those has to land inside our
   * window for the fingerprint comparison alone to be fooled.
   */
  it("discards the verdict when the row was rewritten while the probe ran", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    await store.updateCredential(credential.id, { fingerprint: "fp-1" });
    const stale = { ...credential, fingerprint: "fp-1" };
    const outcome = await runCredentialAuthProbe(stale, deps(store, {
      probeNative: vi.fn(async () => {
        await store.updateCredential(credential.id, {
          fingerprint: null,
          verifiedOk: null,
          verifiedAt: null,
          verificationCode: null,
        });
        return { ok: true, code: "ok" as const };
      }),
    }));

    expect(outcome).toMatchObject({ persisted: false, verified: { ok: false, code: "credential_changed" } });
    const after = await store.getCredential(credential.id);
    expect(after?.verifiedOk).toBeUndefined();
    expect(after?.verificationCode).toBeUndefined();
    expect(after?.fingerprint).toBeUndefined();
  });

  /**
   * A live Codex check may refresh the login, and Codex rotates the refresh
   * token when it does. That write is the probe's own and is synced back, so
   * the verdict belongs to the file now on disk — discarding it would show
   * 结果作废 on the first verify of every idle credential.
   */
  it("keeps the verdict when the only change is the probe's own refresh (Docker: RW mount)", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { fingerprint: "fp-1" });
    const samples = ["fp-1", "fp-2"];
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      fingerprint: vi.fn(async () => samples.shift()!),
      probeNative: vi.fn(async () => ({ ok: true, code: "ok" as const, refreshed: { from: "fp-1", to: "fp-2" } })),
    }));

    expect(outcome).toMatchObject({ persisted: true, verified: { ok: true, code: "ok" } });
    expect(await store.getCredential(credential.id)).toMatchObject({ verifiedOk: true, verificationCode: "ok", fingerprint: "fp-2" });
  });

  it("keeps a rejection after the probe's own refresh moved the row (AX writeback)", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { fingerprint: "fp-1" });
    const samples = ["fp-1", "fp-2"];
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      fingerprint: vi.fn(async () => samples.shift()!),
      probeNative: vi.fn(async () => {
        // What an AX writeback of the refreshed private copy does to the row.
        await store.updateCredential(credential.id, { fingerprint: "fp-2", verifiedOk: null, verifiedAt: null, verificationCode: null });
        return { ok: false, code: "exit_nonzero" as const, refreshed: { from: "fp-1", to: "fp-2" } };
      }),
    }));

    expect(outcome).toMatchObject({ persisted: true, verified: { ok: false, code: "exit_nonzero" } });
    expect(await store.getCredential(credential.id)).toMatchObject({ verifiedOk: false, verificationCode: "exit_nonzero", fingerprint: "fp-2" });
  });

  it.each([
    ["the file ended somewhere else", { from: "fp-1", to: "fp-3" }, "fp-1"],
    ["the probe started from another file", { from: "fp-0", to: "fp-2" }, "fp-1"],
    ["the row moved to a third fingerprint", { from: "fp-1", to: "fp-2" }, "fp-9"],
  ])("still discards the verdict when %s", async (_case, refreshed, rowAfter) => {
    const store = new InMemoryStore();
    const credential = await seed(store, { fingerprint: "fp-1" });
    const samples = ["fp-1", "fp-2"];
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      fingerprint: vi.fn(async () => samples.shift()!),
      probeNative: vi.fn(async () => {
        if (rowAfter !== "fp-1") await store.updateCredential(credential.id, { fingerprint: rowAfter });
        return { ok: true, code: "ok" as const, refreshed };
      }),
    }));

    expect(outcome).toMatchObject({ persisted: false, verified: { code: "credential_changed" } });
    expect((await store.getCredential(credential.id))?.verifiedOk).toBeUndefined();
  });

  it("refuses a disabled credential without touching the probe", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { disabledReason: "owner_blocked" });
    const injected = deps(store);

    await expect(runCredentialAuthProbe(credential, injected))
      .rejects.toBeInstanceOf(CredentialProbeRefusedError);
    expect(injected.probeNative).not.toHaveBeenCalled();
  });

  it("refuses a credential with no directory to probe", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, { method: "apikey", storageDir: undefined });

    await expect(runCredentialAuthProbe(credential, deps(store)))
      .rejects.toMatchObject({ refusal: "not_verifiable" });
  });

  it("refuses a runner_unavailable probe and leaves the stored verdict untouched", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    await store.updateCredential(credential.id, {
      verifiedOk: true,
      verifiedAt: "2026-01-01T00:00:00.000Z",
      verificationCode: "ok",
      fingerprint: "fp-before",
    });
    const fresh = (await store.getCredential(credential.id))!;

    await expect(runCredentialAuthProbe(fresh, deps(store, {
      probeNative: vi.fn(async (): Promise<ProbeResult> => ({ ok: false, code: "runner_unavailable" })),
    }))).rejects.toMatchObject({ refusal: "runner_unavailable" });

    // Column-by-column: a deployment without a runner must be invisible on the
    // row, so nothing downstream can mistake it for a rejected secret.
    const after = await store.getCredential(credential.id);
    expect(after?.verifiedOk).toBe(true);
    expect(after?.verifiedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(after?.verificationCode).toBe("ok");
    expect(after?.fingerprint).toBe("fp-before");
  });

  it("returns the copilot exchange's own diagnosis to the caller", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, {
      agent: undefined,
      method: "copilot",
      storageDir: undefined,
      encryptedMaterial: new Uint8Array([1, 2, 3]),
    });

    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      probeCopilot: vi.fn(async (): Promise<ProbeResult> => ({
        ok: false,
        code: "copilot_exchange_failed",
        detail: "GitHub 返回 401",
      })),
    }));

    expect(outcome.detail).toBe("GitHub 返回 401");
    expect(outcome).toMatchObject({ persisted: true, verified: { ok: false, code: "copilot_exchange_failed" } });
  });

  it("exchanges a bearer for a copilot row carrying its own material, without sampling a directory", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, {
      agent: undefined,
      method: "copilot",
      storageDir: undefined,
      encryptedMaterial: new Uint8Array([1, 2, 3]),
    });
    await store.updateCredential(credential.id, { fingerprint: "keep-me" });
    const injected = deps(store);

    const outcome = await runCredentialAuthProbe(credential, injected);

    expect(injected.probeCopilot).toHaveBeenCalledOnce();
    expect(injected.probeNative).not.toHaveBeenCalled();
    expect(injected.fingerprint).not.toHaveBeenCalled();
    expect(outcome.persisted).toBe(true);
    expect(await store.getCredential(credential.id)).toMatchObject({
      verifiedOk: true,
      verificationCode: "ok",
      fingerprint: "keep-me",
    });
  });

  /**
   * Since P3-1 the refusal runs the other way: a copilot row WITHOUT ciphertext
   * has nothing of its own to test, and the global exchange reads the
   * deployment's github-copilot.json — verifying against it would stamp 已验证
   * on a token this row never had. Only a deployment-level migration row may
   * borrow it — since P3-5 that is the reserved `migrated-copilot` label.
   */
  it("refuses a copilot credential that carries no material of its own", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, {
      agent: undefined,
      method: "copilot",
      storageDir: undefined,
    });
    const before = await store.getCredential(credential.id);
    const injected = deps(store);

    await expect(runCredentialAuthProbe(credential, injected))
      .rejects.toMatchObject({ refusal: "not_verifiable" });
    expect(injected.probeCopilot).not.toHaveBeenCalled();
    expect(await store.getCredential(credential.id)).toEqual(before);
  });

  it("returns the probe detail to the caller and stores none of it", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      probeNative: vi.fn(async () => ({ ok: false, code: "exit_nonzero" as const, detail: "退出码 1：Not logged in" })),
    }));

    expect(outcome.detail).toBe("退出码 1：Not logged in");
    expect(JSON.stringify(await store.getCredential(credential.id))).not.toContain("Not logged in");
  });

  /** Redaction is the function's guarantee, so no future caller can leak it. */
  it("strips token values found in the credential directory out of the detail", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    const outcome = await runCredentialAuthProbe(credential, deps(store, {
      probeNative: vi.fn(async () => ({ ok: false, code: "exit_nonzero" as const, detail: "rejected token ghp_secret" })),
      redactTokens: vi.fn(async () => ["ghp_secret"]),
    }));

    expect(outcome.detail).toBe("rejected token ***");
    expect(outcome.detail).not.toContain("ghp_secret");
  });

  it("clears the three verdict columns together, with the fingerprint spelled out", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store);
    await runCredentialAuthProbe(credential, deps(store));

    await clearCredentialVerification(store, credential.id, { fingerprint: "new" });
    expect(await store.getCredential(credential.id)).toMatchObject({ fingerprint: "new" });
    const cleared = await store.getCredential(credential.id);
    expect(cleared?.verifiedOk).toBeUndefined();
    expect(cleared?.verifiedAt).toBeUndefined();
    expect(cleared?.verificationCode).toBeUndefined();

    await clearCredentialVerification(store, credential.id, { fingerprint: null });
    expect((await store.getCredential(credential.id))?.fingerprint).toBeUndefined();
  });

  it("recognises the deployment-level migration row by its reserved label only", () => {
    const row = (patch: Partial<AgentCredentialRecord>): AgentCredentialRecord => ({
      id: "c1",
      method: "copilot",
      label: MIGRATED_COPILOT_LABEL,
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...patch,
    } as AgentCredentialRecord);

    expect(isDeploymentLevelCopilotRow(row({}))).toBe(true);
    expect(isDeploymentLevelCopilotRow(row({ label: "copilot-alice" }))).toBe(false);
    expect(isDeploymentLevelCopilotRow(row({ method: "oauth" }))).toBe(false);
  });

  it("verifies the migration row in the exact shape the migration mints it: cutover reason and all", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, {
      agent: undefined,
      method: "copilot",
      label: MIGRATED_COPILOT_LABEL,
      storageDir: undefined,
      encryptedMaterial: new Uint8Array([9, 9, 9]),
      // The row is born disabled so it stays out of credential resolution until
      // P3-4; that is orthogonal to whether the token behind it still works.
      disabledReason: "migration_pending_cutover",
    });
    const injected = deps(store);

    const outcome = await runCredentialAuthProbe(credential, injected);

    expect(injected.probeCopilot).toHaveBeenCalledOnce();
    expect(outcome.persisted).toBe(true);
  });

  it("still refuses every other disabled reason", async () => {
    const store = new InMemoryStore();
    const credential = await seed(store, {
      agent: undefined,
      method: "copilot",
      label: MIGRATED_COPILOT_LABEL,
      storageDir: undefined,
      encryptedMaterial: new Uint8Array([9, 9, 9]),
      disabledReason: "owner_blocked",
    });

    await expect(runCredentialAuthProbe(credential, deps(store))).rejects.toMatchObject({ refusal: "disabled" });
  });

  it("always answers with text, including for a code migrated from outside the vocabulary", () => {
    expect(verificationTextFor("ok")).toBe("验证通过");
    expect(verificationTextFor("credential_changed")).toBe("验证期间凭证已被覆盖，结果作废");
    expect(verificationTextFor("weird_code")).toBe("验证状态未知");
  });
});
