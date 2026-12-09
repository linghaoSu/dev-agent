import Fastify from "fastify";
import { expect, it } from "vitest";

import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerProjectPromptRoutes } from "../apps/server/src/http/project-prompt.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

it("lets only the project's Maintainer save or clear instructions", async () => {
  const fastify = Fastify();
  const user = { id: 42, username: "maintainer" } as AuthenticatedGitLabUser;
  fastify.addHook("preHandler", async (request) => {
    if (request.headers["x-test-login"]) setOauthUser(request, user);
  });
  registerProjectPromptRoutes(fastify, {
    store: new InMemoryStore(),
    userAuth: { projectAccessLevel: async (_user, id) => id === 7 ? 40 : id === 8 ? 30 : 0 },
  });

  const headers = { "x-test-login": "1" };
  const url = "/api/projects/7/prompt";
  const prompt = "Use the migration guide.\nRun the API checks.";
  try {
    expect((await fastify.inject({ url })).statusCode).toBe(401);
    const saved = await fastify.inject({ method: "PUT", url, headers, payload: { prompt } });
    expect(saved.json()).toEqual({ prompt, canEdit: true });
    expect((await fastify.inject({ url: "/api/projects/8/prompt", headers })).json()).toEqual({ prompt: "", canEdit: false });
    expect((await fastify.inject({
      url: "/api/projects/8/prompt", method: "PUT", headers, payload: { prompt },
    })).statusCode).toBe(403);
    expect((await fastify.inject({ url: "/api/projects/9/prompt", headers })).statusCode).toBe(403);
    expect((await fastify.inject({ url, headers })).json()).toEqual({ prompt, canEdit: true });
    const cleared = await fastify.inject({ method: "PUT", url, headers, payload: { prompt: " " } });
    expect(cleared.json()).toEqual({ prompt: "", canEdit: true });
  } finally {
    await fastify.close();
  }
});
