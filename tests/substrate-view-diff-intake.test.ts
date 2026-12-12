import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerSubstrateViewDiffIntake } from "../apps/server/src/runtime/substrate/view-diff-intake.ts";
import { VIEW_DIFF_BODY_MAX_BYTES } from "../apps/server/src/runtime/substrate/view-diff-contract.ts";

describe("Substrate comparison diff intake", () => {
  it("checks Actor authorization before forwarding a bounded view result", async () => {
    const app = Fastify();
    const identity = { atespace: "ci", name: "fixture-actor", uid: "c149742c-09b4-46f2-859e-81400f0a0f7d" };
    const input = vi.fn(async () => undefined);
    const record = vi.fn(async (): Promise<"accepted"> => "accepted");
    registerSubstrateViewDiffIntake(app, { input, record }, "https://idp.example.test",
      async token => token === "fixture" ? identity : undefined);
    const url = "/internal/substrate/view-diff/result-1/result";
    try {
      expect((await app.inject({ method: "GET", url: "/internal/substrate/view-diff/input" })).statusCode).toBe(401);
      expect(input).not.toHaveBeenCalled();
      const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
      expect((await app.inject({ method: "PUT", url, headers, payload: " ".repeat(VIEW_DIFF_BODY_MAX_BYTES + 1) })).statusCode).toBe(413);
      expect(record).not.toHaveBeenCalled();
      const payload = { status: "ready" };
      expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(204);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(identity, "result-1", payload);
    } finally { await app.close(); }
  });
});
