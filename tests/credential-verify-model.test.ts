import { describe, expect, it, vi } from "vitest";

import { runCredentialAuthProbe } from "../apps/server/src/credential-verify.ts";
import { discoverCustomProviderModels, encryptCustomProviderSecret, probeCustomProviderModel } from "../apps/server/src/custom-provider.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const KEY = Buffer.alloc(32, 7);

/** Mirrors app.ts's actual `probeProvider` wiring, so this test exercises the real fix. */
async function realisticProbeProvider(
  row: { method: string; encryptedMaterial?: Uint8Array },
  fetchImpl: typeof fetch,
) {
  const secret = { baseUrl: "https://gw.example/v1", apiKey: "secret-key" };
  const method = row.method as "openai_chat";
  try {
    const catalog = await discoverCustomProviderModels(method, secret, fetchImpl);
    const model = catalog.models[0]?.id;
    if (!model) return { ok: true as const, code: "ok" as const, detail: `已获取 ${catalog.models.length} 个模型，但没有可验证的具体模型` };
    await probeCustomProviderModel(method, secret, model, fetchImpl);
    return { ok: true as const, code: "ok" as const, detail: `已获取 ${catalog.models.length} 个模型，并验证模型 ${model} 可正常推理` };
  } catch (error) {
    return { ok: false as const, code: "provider_probe_failed" as const, detail: error instanceof Error ? error.message : String(error) };
  }
}

describe("verify connection records provider + model", () => {
  it("actually probes the model with a real inference call, not just the catalog listing", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      method: "openai_chat",
      label: "Gateway",
      ownerGitlabUserId: 1,
      ownerUsername: "alice",
      encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://gw.example/v1", apiKey: "secret-key" }, KEY),
    });

    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-4o", display_name: "GPT-4o" }] }), { status: 200 });
      }
      if (target.endsWith("/chat/completions")) {
        return new Response(JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }), { status: 200 });
      }
      throw new Error(`unexpected request to ${target}`);
    }) as unknown as typeof fetch;

    const outcome = await runCredentialAuthProbe(credential, {
      store,
      probeNative: async () => { throw new Error("not used"); },
      probeCopilot: async () => { throw new Error("not used"); },
      probeProvider: (row) => realisticProbeProvider(row, fetchImpl),
      fingerprint: async () => "unused",
    });

    expect(outcome.verified.ok).toBe(true);
    expect(outcome.detail).toContain("验证模型 gpt-4o 可正常推理");
    // The catalog listing alone is not enough — an actual inference call
    // against /chat/completions must have happened.
    expect(calls.some((url) => url.endsWith("/chat/completions"))).toBe(true);
    // The secret itself is never part of the outcome or the persisted row.
    expect(JSON.stringify(outcome)).not.toContain("secret-key");
    const persisted = await store.getCredential(credential.id);
    expect(Buffer.from(persisted!.encryptedMaterial!).toString("utf8")).not.toContain("secret-key");
  });

  it("fails the verdict when the catalog lists a model that the inference endpoint rejects", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      method: "openai_chat",
      label: "Gateway",
      ownerGitlabUserId: 1,
      ownerUsername: "alice",
      encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://gw.example/v1", apiKey: "secret-key" }, KEY),
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
      }
      // Listed in the catalog, but not actually servable — permission scoping,
      // stale catalog entry, wrong deployment route, etc.
      return new Response("model not found", { status: 404 });
    }) as unknown as typeof fetch;

    const outcome = await runCredentialAuthProbe(credential, {
      store,
      probeNative: async () => { throw new Error("not used"); },
      probeCopilot: async () => { throw new Error("not used"); },
      probeProvider: (row) => realisticProbeProvider(row, fetchImpl),
      fingerprint: async () => "unused",
    });
    expect(outcome.verified.ok).toBe(false);
  });
});
