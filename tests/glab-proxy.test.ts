import { randomBytes } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import type { ActorWriteAuthUser } from "../apps/server/src/actor-identity.ts";
import {
  GLAB_API_HOST_ENV,
  GLAB_API_PROTOCOL_ENV,
  GLAB_PROXY_ENABLED_ENV,
  GLAB_PROXY_GRANT_PREFIX,
  GLAB_TOKEN_ENV,
  glabClientConfigForOrigin,
  glabProxyEnv,
  issueGlabProxyGrant,
  readGlabProxyGrant,
} from "../apps/server/src/glab-proxy-grant.ts";
import {
  evaluateGlabProxyPolicy,
  isReadOnlyGraphQLBody,
  registerGlabProxyRoutes,
} from "../apps/server/src/http/glab-proxy.ts";
import { parseGlobalEgressAllowedRules } from "../apps/server/src/runtime/substrate/review-config.ts";
import { buildGitLabAuthPreflightRunnerCommand } from "../packages/runner/src/launch-command.ts";

const key = randomBytes(32);
const otherKey = randomBytes(32);
const now = new Date("2026-12-23T09:00:00.000Z");

describe("glab proxy grant", () => {
  it("round-trips grant payload and rejects tampering, wrong keys, and expiry", () => {
    const token = issueGlabProxyGrant({
      kind: "task",
      taskId: "task-1",
      projectId: 42,
      projectPath: "org/current-repo",
      allowCurrentProjectWrite: true,
      gitlabUserId: 1001,
      runOwner: "worker-1",
      now,
    }, key);
    expect(token.startsWith(GLAB_PROXY_GRANT_PREFIX)).toBe(true);
    expect(readGlabProxyGrant(token, key, now)).toEqual({
      kind: "task",
      taskId: "task-1",
      projectId: 42,
      projectPath: "org/current-repo",
      allowCurrentProjectWrite: true,
      gitlabUserId: 1001,
      runOwner: "worker-1",
    });

    expect(readGlabProxyGrant(token, otherKey, now)).toBeUndefined();
    const [iv, tag, cipher] = token.slice(GLAB_PROXY_GRANT_PREFIX.length).split(".");
    const flipped = Buffer.from(cipher!, "base64url");
    flipped[0] = flipped[0]! ^ 0xff;
    expect(readGlabProxyGrant(`${GLAB_PROXY_GRANT_PREFIX}${iv}.${tag}.${flipped.toString("base64url")}`, key, now)).toBeUndefined();
    expect(readGlabProxyGrant(token, key, new Date(now.getTime() + 24 * 60 * 60 * 1000))).toBeUndefined();
  });

  it("builds glab client config and container env from origin", () => {
    const client = glabClientConfigForOrigin("https://gitlab.example.com", "https://ci-agent.example.com:8443", "ci-agent-glab-abc");
    expect(client).toEqual({
      host: "gitlab.example.com",
      apiHost: "ci-agent.example.com:8443",
      apiProtocol: "https",
      token: "ci-agent-glab-abc",
    });
    expect(glabProxyEnv(client!)).toEqual({
      [GLAB_API_HOST_ENV]: "ci-agent.example.com:8443",
      [GLAB_API_PROTOCOL_ENV]: "https",
      [GLAB_TOKEN_ENV]: "ci-agent-glab-abc",
      [GLAB_PROXY_ENABLED_ENV]: "1",
      GITLAB_HOST: "gitlab.example.com",
      GL_HOST: "gitlab.example.com",
      GLAB_NO_PROMPT: "true",
    });
  });
});

describe("glab proxy policy", () => {
  const writableGrant = {
    kind: "task" as const,
    taskId: "task-1",
    projectId: 42,
    projectPath: "org/current-repo",
    allowCurrentProjectWrite: true,
  };
  const readOnlyGrant = {
    ...writableGrant,
    allowCurrentProjectWrite: false,
  };

  it("allows GET across all projects and blocks sensitive endpoints", () => {
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/user", readOnlyGrant)).toEqual({ allowed: true });
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/other%2Frepo/merge_requests", readOnlyGrant)).toEqual({ allowed: true });
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/999/repository/files/src%2Findex.ts/raw", readOnlyGrant)).toEqual({ allowed: true });

    expect(evaluateGlabProxyPolicy("GET", "/api/v4/personal_access_tokens", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/42/variables", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/999/variables.json", readOnlyGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/999/triggers", readOnlyGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/999/triggers.json", readOnlyGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/admin/users", writableGrant).allowed).toBe(false);
  });

  it("enforces write scope to the current project only", () => {
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/merge_requests/1/notes", writableGrant)).toEqual({ allowed: true });
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/org%2Fcurrent-repo/issues", writableGrant)).toEqual({ allowed: true });

    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/999/issues", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/org%2Fother-repo/merge_requests", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("DELETE", "/api/v4/projects/42", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/access_tokens", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/triggers", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/variables.json", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/issues/1/clone", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/issues/1/move", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/fork", writableGrant).allowed).toBe(false);
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/merge_requests/1/notes", readOnlyGrant).allowed).toBe(false);
  });

  it("rejects path traversal sequences", () => {
    expect(evaluateGlabProxyPolicy("GET", "/api/v4/projects/42/../../admin", writableGrant)).toMatchObject({ allowed: false, status: 400 });
    expect(evaluateGlabProxyPolicy("POST", "/api/v4/projects/42/%2e%2e/999/issues", writableGrant)).toMatchObject({ allowed: false, status: 400 });
  });

  it("allows read-only GraphQL queries and blocks mutations including comment-masked attempts", () => {
    expect(isReadOnlyGraphQLBody(Buffer.from(JSON.stringify({
      query: "# mutation comment\nquery { project(fullPath: \"other/mutation\") { name } }",
    })))).toBe(true);
    expect(isReadOnlyGraphQLBody(Buffer.from(JSON.stringify({
      query: "{ currentUser { username } }",
    })))).toBe(true);
    expect(isReadOnlyGraphQLBody(Buffer.from(JSON.stringify({
      query: "mutation { createNote(input: { body: \"hi\" }) { errors } }",
    })))).toBe(false);
    expect(isReadOnlyGraphQLBody(Buffer.from(JSON.stringify({
      query: "# \"\"\"\nmutation { createNote(input: { body: \"bypass\" }) { errors } }\n# \"\"\"",
    })))).toBe(false);
    expect(isReadOnlyGraphQLBody(Buffer.from(JSON.stringify({
      query: "{ project(fullPath: \"other/repo\") { ciVariables { nodes { key value } } } }",
    })))).toBe(false);
  });
});

describe("glab proxy HTTP route", () => {
  const runningTask = {
    id: "task-1",
    status: "RUNNING",
    runOwner: "worker-1",
    project: { id: 42, pathWithNamespace: "org/current-repo" },
  } as unknown as Task;

  it("proxies cross-project GET and current-project POST while blocking cross-project POST", async () => {
    let active = runningTask;
    const forwarded: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const app = Fastify();
    registerGlabProxyRoutes(app, {
      gitlabUrl: "https://gitlab.example.com",
      gitlabToken: "bot-secret-token",
      key,
      getTask: async (id) => (id === "task-1" ? active : undefined),
      authenticateUserId: async (uid): Promise<ActorWriteAuthUser | undefined> =>
        uid === 1001 ? { id: 1001, username: "alice", accessToken: "actor-oauth-token", scopes: ["api"] } : undefined,
      fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
        forwarded.push({
          url: String(url),
          method: init?.method ?? "GET",
          headers: new Headers(init?.headers),
          ...(init?.body ? { body: Buffer.from(init.body as Uint8Array).toString("utf8") } : {}),
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "999999" },
        });
      }) as typeof fetch,
      now: () => now,
    });

    const token = issueGlabProxyGrant({
      kind: "task",
      taskId: "task-1",
      projectId: 42,
      projectPath: "org/current-repo",
      allowCurrentProjectWrite: true,
      gitlabUserId: 1001,
      runOwner: "worker-1",
      now,
    }, key);

    const unauthorized = await app.inject({ method: "GET", url: "/api/v4/projects/999" });
    expect(unauthorized.statusCode).toBe(401);

    const readOther = await app.inject({
      method: "GET",
      url: "/api/v4/projects/other%2Fkpanda-ui/merge_requests?state=opened",
      headers: { "private-token": token },
    });
    expect(readOther.statusCode).toBe(200);
    expect(readOther.headers["content-length"]).not.toBe("999999");
    expect(forwarded[0]?.url).toBe("https://gitlab.example.com/api/v4/projects/other%2Fkpanda-ui/merge_requests?state=opened");
    expect(forwarded[0]?.headers.get("authorization")).toBe("Bearer actor-oauth-token");
    expect(forwarded[0]?.headers.get("private-token")).toBeNull();

    const writeOther = await app.inject({
      method: "POST",
      url: "/api/v4/projects/other%2Fkpanda-ui/issues",
      headers: { "private-token": token, "content-type": "application/json" },
      payload: JSON.stringify({ title: "blocked" }),
    });
    expect(writeOther.statusCode).toBe(403);

    const writeCurrent = await app.inject({
      method: "POST",
      url: "/api/v4/projects/org%2Fcurrent-repo/merge_requests/7/notes",
      headers: { "private-token": token, "content-type": "application/json" },
      payload: JSON.stringify({ body: "allowed" }),
    });
    expect(writeCurrent.statusCode).toBe(200);
    expect(forwarded[1]?.url).toBe("https://gitlab.example.com/api/v4/projects/org%2Fcurrent-repo/merge_requests/7/notes");
    active = { ...runningTask, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" };
    const implementation = await app.inject({ method: "POST", url: "/api/v4/projects/42/repository/commits",
      headers: { "private-token": token }, payload: { branch: "topic" } });
    expect(implementation.statusCode).toBe(403);
    expect(forwarded).toHaveLength(2);

    await app.close();
  });
});

describe("launch-command glab preflight", () => {
  it("writes glab config.yml pointing at the server proxy when CI_AGENT_GLAB_* env vars are set", () => {
    const command = buildGitLabAuthPreflightRunnerCommand(["echo", "ok"], { consumePromptStdin: false });
    const script = command.join(" ");
    expect(script).toContain("CI_AGENT_GLAB_API_HOST");
    expect(script).toContain("CI_AGENT_GLAB_TOKEN");
    expect(script).toContain("CI_AGENT_GLAB_PROXY=1");
    expect(script).toContain("unset CI_AGENT_GLAB_TOKEN");
  });
});

describe("global Substrate egress allowlist", () => {
  it("parses host, host:port, and origin entries while skipping already-covered targets", () => {
    const existing = [
      { https: { hostnames: ["gitlab.example.com"], ports: { numbers: [443] } } },
    ];
    const rules = parseGlobalEgressAllowedRules([
      "gitlab.example.com",
      "https://extra.example.com",
      "internal.example.com:8443",
      "http://plain.example.com:8080",
    ], existing);
    expect(rules).toEqual([
      { tlsPassthrough: { hostnames: ["extra.example.com"], ports: { numbers: [443] } } },
      { tlsPassthrough: { hostnames: ["internal.example.com"], ports: { numbers: [8443] } } },
      { http: { hostnames: ["plain.example.com"], ports: { numbers: [8080] } } },
    ]);
    expect(() => parseGlobalEgressAllowedRules(["https://bad.example.com/path"])).toThrow();
    expect(() => parseGlobalEgressAllowedRules(["not a host"])).toThrow();
  });
});
