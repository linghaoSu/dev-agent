import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { registerSubstrateViewHoverIntake } from "../apps/server/src/runtime/substrate/view-hover-intake.ts";
import { VIEW_HOVER_RESULT_MAX_BYTES } from "../apps/server/src/ports/review-view-hover.ts";

describe("native review-view hover intake", () => {
  it("passes only an authenticated exact Actor to the claim-fenced receipt", async () => {
    const app = Fastify();
    const actor = { atespace: "ci", name: "hover-x", uid: "a3c4be66-d9f8-4cbb-99f7-8980fb748934" };
    const repo = "https://git.example.test/project/repo.git";
    const context = { runId: "hover-x", repositoryUrl: repo, headSha: "a".repeat(40), baseSha: "b".repeat(40),
      targets: [], maxTokensPerFile: 100, fullFileMaxLines: 1, budgetMs: 1000 };
    const input = vi.fn(async () => context);
    const record = vi.fn(async () => "accepted" as const);
    registerSubstrateViewHoverIntake(app, { input, record }, "https://issuer.example.test",
      async token => token === "matching.jwt" ? actor : undefined);
    try {
      const path = "/internal/substrate/view-hover";
      expect((await app.inject({ method: "GET", url: `${path}/input` })).statusCode).toBe(401);
      expect(input).not.toHaveBeenCalled();
      const headers = { authorization: "Bearer matching.jwt" };
      const loaded = await app.inject({ method: "GET", url: `${path}/input`, headers });
      expect(loaded.json()).toEqual(context);
      expect(loaded.headers["cache-control"]).toBe("no-store");
      expect(input).toHaveBeenCalledWith(actor);
      expect((await app.inject({ method: "PUT", url: `${path}/hover-x/result`, headers,
        payload: { status: "failed" } })).statusCode).toBe(204);
      expect(record).toHaveBeenCalledWith(actor, "hover-x", { status: "failed" });
      expect((await app.inject({ method: "PUT", url: `${path}/hover-x/result`, headers,
        payload: { data: "0".repeat(VIEW_HOVER_RESULT_MAX_BYTES) } })).statusCode).toBe(413);
      expect(record).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });
});
