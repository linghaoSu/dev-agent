import { describe, expect, it } from "vitest";

import { credentialCandidatesForAgent, disabledReasonTextFor, systemFallbackCandidateIds, systemFallbackCredentialIds, type SystemFallbackCandidate } from "../apps/server/src/credential-system-fallback.ts";
import type { CredentialMethod } from "../apps/server/src/store.ts";

const bind = (credentialId: string, credential: { agent?: "codex" | "claude" | "opencode"; method?: CredentialMethod; disabledReason?: string }): SystemFallbackCandidate =>
  ({ credentialId, credential: { method: "apikey", ...credential } });

describe("systemFallbackCredentialIds", () => {
  it("keeps only the newest eligible binding per agent", () => {
    // Input order is boundAt-descending, matching the store's binding lists.
    const ids = systemFallbackCredentialIds([
      bind("newer", { agent: "codex" }),
      bind("older", { agent: "codex" }),
      bind("claude", { agent: "claude" }),
    ]);
    expect([...ids].sort()).toEqual(["claude", "newer"]);
  });

  it("skips copilot, disabled and agent-less rows", () => {
    const ids = systemFallbackCredentialIds([
      bind("copilot", { agent: "codex", method: "copilot" }),
      bind("disabled", { agent: "claude", disabledReason: "migration_owner_missing" }),
      bind("agentless", {}),
    ]);
    expect(ids.size).toBe(0);
  });
});

describe("systemFallbackCandidateIds", () => {
  it("keeps every row a task could still resolve to, including copilot and older same-agent rows", () => {
    const ids = systemFallbackCandidateIds([
      bind("newer", { agent: "codex" }),
      bind("older", { agent: "codex" }),
      bind("copilot", { agent: undefined, method: "copilot" }),
    ]);
    expect([...ids].sort()).toEqual(["copilot", "newer", "older"]);
  });

  it("drops disabled and agent-less non-copilot rows, which the resolver filters out too", () => {
    const ids = systemFallbackCandidateIds([
      bind("disabled", { agent: "claude", disabledReason: "migration_owner_missing" }),
      bind("agentless", {}),
      { ...bind("unmapped", { method: "openai_responses" }), runnerAgent: "codex" },
    ]);
    expect(ids.size).toBe(0);
  });
});

describe("credentialCandidatesForAgent", () => {
  it("shares the resolver's exact-runner and model-mapping rules", () => {
    const candidates = credentialCandidatesForAgent([
      {
        ...bind("legacy", { method: "copilot" }),
        id: "legacy-binding",
        boundAt: "2026-09-17T10:00:02.000Z",
      },
      {
        ...bind("exact", { agent: "codex" }),
        id: "exact-binding",
        runnerAgent: "codex" as const,
        boundAt: "2026-09-17T10:00:01.000Z",
      },
      {
        ...bind("unmapped", { method: "openai_responses" }),
        id: "unmapped-binding",
        runnerAgent: "codex" as const,
        boundAt: "2026-09-17T10:00:03.000Z",
      },
    ], "codex");

    expect(candidates.map((candidate) => candidate.credentialId)).toEqual(["exact", "legacy"]);
  });

  it("does not offer a legacy Copilot wildcard to opencode", () => {
    const candidates = credentialCandidatesForAgent([
      { ...bind("legacy", { method: "copilot" }), id: "legacy-binding" },
      { ...bind("native", { agent: "opencode" }), id: "native-binding" },
    ], "opencode");

    expect(candidates.map((candidate) => candidate.credentialId)).toEqual(["native"]);
  });
});

describe("disabledReasonTextFor", () => {
  it("renders the stored enum for operators and passes unknown values through", () => {
    expect(disabledReasonTextFor("migration_owner_missing")).toBe("迁移时未能确定所有者");
    expect(disabledReasonTextFor("owner_blocked")).toBe("所有者已被停用");
    expect(disabledReasonTextFor("some_future_reason")).toBe("some_future_reason");
  });
});
