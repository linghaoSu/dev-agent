// The platform's port implementations handed to capability modules (apps/server/src/module-ports.ts,
// consolidation-plan-2026-11 「1.2 的 MR 拆分」 M7c).
import { describe, expect, it, vi } from "vitest";

import { defaultReviewViewHoverConfig, loadConfig } from "../apps/server/src/config.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

function ports(hover: boolean) {
  const config = loadConfig({});
  config.reviewViewHover = hover ? { ...defaultReviewViewHoverConfig("/srv"), enabled: true, root: "/srv/hover" } : undefined;
  return createModulePorts({
    store: new InMemoryStore(),
    config,
    userAuth: { projectAccessLevel: async () => 30 },
    enqueue: async () => undefined,
    log: () => undefined,
  });
}

describe("createModulePorts", () => {
  it("gives storage areas under the hover root, exactly where they were before", () => {
    expect(ports(true).storage.dataRoot("ondemand")).toBe("/srv/hover/ondemand");
    expect(ports(true).storage.dataRoot("cache")).toBe("/srv/hover/cache");
  });

  it("refuses a storage area, with the reason, when no hover root is configured", () => {
    expect(() => ports(false).storage.dataRoot("ondemand")).toThrow(/REVIEW_VIEW_HOVER_ROOT/);
  });

  it("refuses the bot identity, with the reason, when no bot client was handed in", () => {
    expect(() => ports(true).gitlab.asBot()).toThrow(/机器人身份/);
  });

  it("acts in the user's name with the user's own token, never the bot's", async () => {
    const headers: Headers[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      headers.push(new Headers(init?.headers));
      return Response.json({ id: 1, path_with_namespace: "g/p" });
    }));
    try {
      const client = ports(true).gitlab.asUser({ id: 7, username: "dev", accessToken: "user-token" } as never);
      await client.getProject(1);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(headers).toHaveLength(1);
    expect(headers[0]!.get("authorization")).toBe("Bearer user-token");
    expect(headers[0]!.has("private-token")).toBe(false);
  });

  it("gives the settings read port (X3; was left out while it had no implementation)", async () => {
    const settings = ports(true).settings;
    expect(typeof settings.effective).toBe("function");
    expect(await settings.effective("profile.injectMaxRules", { scope: "project", ref: "7" })).toMatchObject({ source: "default" });
  });

  it("gives the model credential port (P2-1)", () => {
    expect(typeof ports(true).modelCredentials.resolveEmbeddingCredential).toBe("function");
  });
});
