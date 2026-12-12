import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import type { GitLabUserCredentialStore } from "../../apps/server/src/store.ts";
import { encrypt } from "../../apps/server/src/token-cipher.ts";

const gitlabOrigin = "https://proof.gitlab.session.ci.example.invalid";
const projectId = 7;
const mergeRequestIid = 11;
const opaque = () => randomBytes(32).toString("base64url");

export function createFixtureGitLabCredentials() {
  if (process.env.GITHUB_ACTIONS !== "true" || !process.env.SMOKE_NONCE) {
    throw new Error("Synthetic GitLab authentication requires the hosted Session fixture");
  }
  return {
    webhookSecret: opaque(), gitlabToken: opaque(),
    gitlabOAuthClientId: "fixture-client", gitlabOAuthClientSecret: opaque(),
    gitlabUserTokenEncryptionKey: randomBytes(32).toString("base64"),
    users: [
      { id: 7, username: "fixture-owner", selector: opaque(), accessToken: opaque() },
      { id: 8, username: "fixture-other", selector: opaque(), accessToken: opaque() },
    ] as const,
  };
}

type FixtureCredentials = ReturnType<typeof createFixtureGitLabCredentials>;

export async function seedFixtureGitLabAuth(store: GitLabUserCredentialStore, config: AppConfig, credentials: FixtureCredentials) {
  const { users, ...authConfig } = credentials;
  const auth = { ...config, ...authConfig, gitlabUrl: gitlabOrigin };
  const key = Buffer.from(credentials.gitlabUserTokenEncryptionKey, "base64");
  for (const user of users) {
    await store.upsertGitLabUserCredential({
      gitlabUserId: user.id, username: user.username,
      selectorHash: createHash("sha256").update(user.selector).digest("hex"),
      encryptedAccessToken: encrypt(user.accessToken, key), encryptedRefreshToken: encrypt(opaque(), key),
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), scopes: ["api", "write_repository"],
    });
  }
  const [owner, other] = users;
  return {
    config: auth, userAuth: new GitLabUserAuth(auth, store),
    ownerId: owner.id, ownerCookie: `ci_agent_gitlab_session=${owner.selector}`,
    otherCookie: `ci_agent_gitlab_session=${other.selector}`,
    webhookHeader: { "x-gitlab-token": credentials.webhookSecret },
  };
}

export function normalSessionOpenNote(credentials: FixtureCredentials, targetSha: string, identity: "owner" | "other") {
  const user = credentials.users[identity === "owner" ? 0 : 1];
  return {
    object_kind: "note", event_type: "note", user: { id: user.id, username: user.username },
    project: { id: projectId, path_with_namespace: "fixture/session" },
    object_attributes: { id: identity === "owner" ? 301 : 303, note: "/session open" },
    merge_request: { iid: mergeRequestIid, title: "Synthetic native Session", state: "opened",
      source_branch: "topic", target_branch: "main", last_commit: { id: targetSha } },
  };
}

/** Route only the synthetic GitLab API. The separate CGI handler owns the repository path. */
export function createFixtureGitLabApi(credentials: FixtureCredentials, targetSha: string) {
  const project = `/api/v4/projects/${projectId}`;
  const mr = `${project}/merge_requests/${mergeRequestIid}`;
  return (request: IncomingMessage, response: ServerResponse): boolean => {
    const { pathname } = new URL(request.url ?? "/", gitlabOrigin);
    if (!pathname.startsWith("/api/v4/")) return false;
    const reply = (status: number, body: object) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
      return true;
    };
    const user = credentials.users.find(user => request.headers.authorization === `Bearer ${user.accessToken}`);
    const bot = request.headers["private-token"] === credentials.gitlabToken;
    if (!user && !bot) return reply(401, { error: "Synthetic GitLab authorization required" });
    if (request.method === "GET") {
      if (pathname === "/api/v4/user" && user) return reply(200, { id: user.id, username: user.username });
      const owner = credentials.users[0];
      if (bot && pathname === `/api/v4/users/${owner.id}`) return reply(200, { id: owner.id, username: owner.username, state: "active" });
      if (bot && pathname === `${project}/members/all/${owner.id}`) return reply(200, { id: owner.id, access_level: 40 });
      if (pathname === project) return reply(200, { id: projectId, path_with_namespace: "fixture/session",
        default_branch: "main", permissions: { project_access: { access_level: 30 } } });
      if (pathname === mr) return reply(200, { id: 411, iid: mergeRequestIid, project_id: projectId,
        title: "Synthetic native Session", source_branch: "topic", target_branch: "main", state: "opened", sha: targetSha });
    }
    if (pathname === `${mr}/notes` && request.method === "POST" && bot) {
      request.resume();
      return reply(201, { id: 302 });
    }
    return reply(404, { error: "Unknown synthetic GitLab API path" });
  };
}
