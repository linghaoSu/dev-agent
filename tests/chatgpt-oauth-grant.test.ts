import { describe, expect, it, vi } from "vitest";

import { createChatGptOAuthAccess, encodeChatGptOAuthGrant, parseChatGptOAuthGrant } from "../apps/server/src/agents/codex/chatgpt-oauth-grant.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../apps/server/src/store.ts";

describe("ChatGPT gateway authorization", () => {
  it("reuses one replacement across concurrent requests from two control-plane instances", async () => {
    const key = Buffer.alloc(32, 1);
    const initial = parseChatGptOAuthGrant({ version: 1, accessToken: "test-expired", refreshToken: "test-first-refresh",
      scopes: ["chatgpt.tokens.use.direct"], clientId: "test-app", hostId: "test-host",
      expiresAt: new Date(Date.now() - 60_000).toISOString() })!;
    let credential: AgentCredentialRecord = { id: "test-row", agent: "codex", method: "chatgpt_oauth", label: "test",
      ownerGitlabUserId: 1, ownerUsername: "tester", createdAt: initial.expiresAt, updatedAt: initial.expiresAt,
      fingerprint: "original", encryptedMaterial: encodeChatGptOAuthGrant(initial, key) };
    const store: Pick<AgentCredentialStore, "getCredential" | "updateCredential"> = {
      async getCredential() { return credential; },
      async updateCredential(_id, patch, expected) {
        if (expected?.fingerprint !== credential.fingerprint) return;
        credential = { ...credential, fingerprint: patch.fingerprint ?? undefined, encryptedMaterial: patch.encryptedMaterial ?? undefined };
        return credential;
      },
    };
    let finish!: (response: Response) => void;
    let exchanged!: () => void;
    const started = new Promise<void>(resolve => { exchanged = resolve; });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
      exchanged();
      return new Promise<Response>(resolve => { finish = resolve; });
    });
    const first = createChatGptOAuthAccess(store, fetcher);
    const second = createChatGptOAuthAccess(store, fetcher);
    const firstRequest = first(credential, key);
    await started;
    const secondRequest = second(credential, key);
    finish(Response.json({ access_token: "test-fresh", refresh_token: "test-replacement-refresh", expires_in: 300 }));
    await expect(Promise.all([firstRequest, secondRequest])).resolves.toEqual(["test-fresh", "test-fresh"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://auth.openai.com/api/accounts/oauth/token");
    expect(await first(credential, key)).toBe("test-fresh");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
