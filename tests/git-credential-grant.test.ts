import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";

import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import type { ActorWriteAuthUser } from "../apps/server/src/actor-identity.ts";
import {
  createActorTokenFeed,
  GIT_CREDENTIAL_GRANT_ENV,
  GIT_CREDENTIAL_GRANT_PREFIX,
  GIT_CREDENTIAL_PATH,
  GIT_CREDENTIAL_URL_ENV,
  gitCredentialEnv,
  issueGitCredentialGrant,
  issueSessionGitCredentialGrant,
  readGitCredentialGrant,
  type SessionGitCredentialGrant,
} from "../apps/server/src/git-credential-grant.ts";
import { gitHttp } from "../fixtures/docker-issue-plan/gitlab.mts";
import { buildGitLabAuthPreflightRunnerCommand } from "../packages/runner/src/launch-command.ts";
import { registerGitCredentialRoute } from "../apps/server/src/http/git-credential.ts";

const run = promisify(execFile);
const key = randomBytes(32);
const otherKey = randomBytes(32);
const now = new Date("2026-11-17T06:39:12.000Z");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe("git credential grant", () => {
  it("round-trips task and actor, and rejects tampering, other keys and expiry", () => {
    const grant = issueGitCredentialGrant({ taskId: "task-1", gitlabUserId: 2017, runOwner: "owner-a", now }, key);
    expect(grant.startsWith(GIT_CREDENTIAL_GRANT_PREFIX)).toBe(true);
    expect(readGitCredentialGrant(grant, key, now)).toEqual({ taskId: "task-1", gitlabUserId: 2017, runOwner: "owner-a" });

    expect(readGitCredentialGrant(grant, otherKey, now)).toBeUndefined();
    // Flip one ciphertext byte so the grant is always actually altered.
    const [iv, tag, cipher] = grant.slice(GIT_CREDENTIAL_GRANT_PREFIX.length).split(".");
    const flipped = Buffer.from(cipher!, "base64url");
    flipped[0] = flipped[0]! ^ 0xff;
    expect(readGitCredentialGrant(`${GIT_CREDENTIAL_GRANT_PREFIX}${iv}.${tag}.${flipped.toString("base64url")}`, key, now)).toBeUndefined();
    expect(readGitCredentialGrant(grant.slice(GIT_CREDENTIAL_GRANT_PREFIX.length), key, now)).toBeUndefined();
    expect(readGitCredentialGrant(undefined, key, now)).toBeUndefined();
    expect(readGitCredentialGrant(grant, key, new Date(now.getTime() + 24 * 60 * 60 * 1000))).toBeUndefined();
  });

  it("builds container env with the credential URL under the given base", () => {
    expect(gitCredentialEnv("http://127.0.0.1:8080/", "ci-agent-git-x")).toEqual({
      [GIT_CREDENTIAL_URL_ENV]: `http://127.0.0.1:8080${GIT_CREDENTIAL_PATH}`,
      [GIT_CREDENTIAL_GRANT_ENV]: "ci-agent-git-x",
    });
  });
});

describe("git credential route", () => {
  const actor = { gitlabUserId: 2017, username: "sample-maintainer" };
  const runningFix = {
    id: "task-1",
    trigger: "SLASH_FIX",
    status: "RUNNING",
    triggerActor: actor,
    runOwner: "owner-a",
    runClaimUntil: new Date(now.getTime() + 60_000).toISOString(),
  } as unknown as Task;
  const user = (overrides: Partial<ActorWriteAuthUser> = {}): ActorWriteAuthUser => ({
    id: 2017,
    username: "sample-maintainer",
    scopes: ["api", "write_repository"],
    accessToken: "current-oauth-token",
    ...overrides,
  });

  async function setup(options: {
    task?: Task;
    /** Task rows returned after the GitLab round trip (the second lookup). */
    taskAfterAuth?: Task;
    authenticate?: () => Promise<ActorWriteAuthUser | undefined>;
    loggerUnavailable?: boolean;
    onResponseClose?: () => void;
    onTokenServed?: () => void;
    sessionGrantLive?: (grant: SessionGitCredentialGrant) => Promise<boolean>;
    recordSessionToken?: (grant: SessionGitCredentialGrant, token: string) => Promise<boolean>;
    hasDeveloperAccess?: (user: ActorWriteAuthUser, projectId: number) => Promise<boolean>;
  } = {}) {
    const redemptions: Record<string, unknown>[] = [];
    const app = Fastify({
      genReqId: () => "git-credential-request",
      disableRequestLogging: true,
      logger: { stream: new Writable({
        write(chunk, _encoding, done) {
          const event = JSON.parse(String(chunk));
          if (event.event === "git_credential_redeemed") redemptions.push(event);
          done();
        },
      }) },
    });
    if (options.onResponseClose) {
      const onResponseClose = options.onResponseClose;
      app.addHook("onRequest", async (_request, reply) => {
        reply.raw.once("close", onResponseClose);
      });
    }
    if (options.loggerUnavailable) {
      app.addHook("onRequest", async request => {
        request.log.info = () => { throw new Error("log sink unavailable"); };
      });
    }
    const calls: number[] = [];
    const served: Array<[number, string]> = [];
    let authenticated = false;
    registerGitCredentialRoute(app, {
      key,
      getTask: async (id) => {
        if (id !== "task-1") return undefined;
        return authenticated && options.taskAfterAuth ? options.taskAfterAuth : options.task ?? runningFix;
      },
      onTokenServed: (gitlabUserId, token) => {
        served.push([gitlabUserId, token]);
        options.onTokenServed?.();
      },
      authenticateUserId: async (gitlabUserId) => {
        calls.push(gitlabUserId);
        authenticated = true;
        return options.authenticate ? options.authenticate() : user();
      },
      hasWriteScope: (candidate) => candidate.scopes.includes("write_repository") || candidate.scopes.includes("api"),
      sessionGrantLive: options.sessionGrantLive,
      recordSessionToken: options.recordSessionToken ?? (async () => true),
      hasDeveloperAccess: options.hasDeveloperAccess,
      now: () => now,
    });
    await app.ready();
    const get = (grant?: string, repository?: string) => app.inject({
      method: "GET",
      url: GIT_CREDENTIAL_PATH,
      headers: { ...(grant ? { authorization: `Bearer ${grant}` } : {}), ...(repository ? { "x-ci-agent-git-repository": repository } : {}) },
    });
    return { app, get, calls, served, redemptions };
  }

  const grantFor = (gitlabUserId = 2017, taskId = "task-1", runOwner = "owner-a") =>
    issueGitCredentialGrant({ taskId, gitlabUserId, runOwner, now }, key);

  it("redeems an exact signed-in Session grant against current owner, repo and membership", async () => {
    const task = { ...runningFix, status: "COMPLETED", project: { id: 123, pathWithNamespace: "org/review" } } as Task;
    const identity = { taskId: task.id, sessionId: "session-a", gitlabUserId: 2017, projectId: 123, repositories: ["org/review"] };
    const grant = issueSessionGitCredentialGrant({ ...identity, expiresAt: new Date(now.getTime() + 60_000).toISOString() }, key);
    let live = true;
    let developer = true;
    let authenticatedUser = user();
    const { app, get, calls } = await setup({ task, authenticate: async () => authenticatedUser,
      sessionGrantLive: async claim => { expect(claim).toEqual(identity); return live; },
      hasDeveloperAccess: async (actor, projectId) => {
        expect(actor.id).toBe(identity.gitlabUserId);
        expect(projectId).toBe(identity.projectId);
        return developer;
      },
    });
    try {
      expect((await get(grant)).statusCode).toBe(403);
      expect((await get(grant, "org/different")).statusCode).toBe(403);
      expect(calls).toEqual([]);
      expect((await get(grant, "org/review")).body).toBe("current-oauth-token");
      authenticatedUser = user({ accessToken: "rotated-oauth-token" });
      expect((await get(grant, "org/review")).body).toBe("rotated-oauth-token");
      developer = false;
      expect((await get(grant, "org/review")).statusCode).toBe(403);
      developer = true;
      authenticatedUser = user({ id: 401 });
      expect((await get(grant, "org/review")).statusCode).toBe(403);
      live = false;
      expect((await get(grant, "org/review")).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("does not serve a Session token without committed redaction evidence", async () => {
    const task = { ...runningFix, status: "COMPLETED", project: { id: 123, pathWithNamespace: "org/review" } } as Task;
    const { app, get, served } = await setup({ task, sessionGrantLive: async () => true,
      hasDeveloperAccess: async () => true, recordSessionToken: async () => false });
    try {
      const grant = issueSessionGitCredentialGrant({ taskId: task.id, sessionId: "session-a", gitlabUserId: 2017,
        projectId: 123, repositories: ["org/review"], expiresAt: new Date(now.getTime() + 60_000).toISOString() }, key);
      const response = await get(grant, "org/review");
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain("current-oauth-token");
      expect(served).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("uses the rotated Session credential for real Git fetch and push", async () => {
    const task = { ...runningFix, status: "COMPLETED", project: { id: 123, pathWithNamespace: "org/review" } } as Task;
    let currentOAuth = "synthetic-launch-oauth";
    let developer = true;
    const { app, served } = await setup({ task, authenticate: async () => user({ accessToken: currentOAuth }),
      sessionGrantLive: async () => true, hasDeveloperAccess: async () => developer });
    const tmp = await mkdtemp(join(tmpdir(), "ci-agent-session-git-"));
    const local = join(tmp, "local");
    const remote = join(tmp, "org", "review.git");
    const gitRequests: string[] = [];
    const gitlab = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (!url.pathname.startsWith("/org/review.git/")) return response.writeHead(404).end();
      const expected = "Basic " + Buffer.from(`oauth2:${currentOAuth}`).toString("base64");
      if (request.headers.authorization !== expected) {
        return response.writeHead(401, { "www-authenticate": 'Basic realm="Session Git fixture"' }).end();
      }
      gitRequests.push(url.pathname);
      gitHttp(request, response, tmp, url);
    });
    const git = async (cwd: string, ...args: string[]) =>
      (await run("git", args, { cwd, timeout: 5_000 })).stdout.trim();
    try {
      await mkdir(join(tmp, "org"));
      await git(tmp, "init", "--bare", "--initial-branch=main", remote);
      await git(remote, "config", "http.receivepack", "true");
      await git(tmp, "init", "--initial-branch=main", local);
      await git(local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "Synthetic seed");
      await git(local, "push", remote, "HEAD:refs/heads/main");
      gitlab.listen(0, "127.0.0.1");
      await once(gitlab, "listening");
      const address = gitlab.address();
      if (!address || typeof address === "string") throw new Error("Fixture Git address unavailable");
      const gitlabUrl = `http://127.0.0.1:${address.port}`;
      const callback = await app.listen({ host: "127.0.0.1", port: 0 });
      const grant = issueSessionGitCredentialGrant({ taskId: task.id, sessionId: "session-a", gitlabUserId: 2017,
        projectId: 123, repositories: ["org/review"], expiresAt: new Date(now.getTime() + 60_000).toISOString() }, key);
      const launchToken = currentOAuth;
      const repo = `${gitlabUrl}/org/review.git`;
      const sessionGit = (...args: string[]) => {
        const [shell, ...command] = buildGitLabAuthPreflightRunnerCommand(
          ["git", "-c", `credential.${gitlabUrl}.useHttpPath=true`, "-c", `credential.${gitlabUrl}.helper=`, ...args],
          { consumePromptStdin: false, workspace: local, codegraph: false });
        return run(shell!, command, { cwd: local, timeout: 5_000, env: { ...process.env,
          HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GITLAB_URL: gitlabUrl, GITLAB_TOKEN: launchToken,
          ...gitCredentialEnv(callback, grant) } });
      };
      await sessionGit("fetch", repo, "refs/heads/main");
      currentOAuth = "synthetic-rotated-oauth";
      await sessionGit("push", repo, "HEAD:refs/heads/session-push");
      await sessionGit("fetch", repo, "refs/heads/session-push");
      expect(await git(local, "rev-parse", "FETCH_HEAD")).toBe(await git(local, "rev-parse", "HEAD"));
      expect(gitRequests).toContain("/org/review.git/git-receive-pack");
      expect(served.map(([, token]) => token)).toContain(currentOAuth);
      developer = false;
      await expect(sessionGit("push", repo, "HEAD:refs/heads/refused")).rejects.toThrow();
      await expect(git(remote, "rev-parse", "--verify", "refs/heads/refused")).rejects.toThrow();
    } finally {
      if (gitlab.listening) await new Promise<void>(resolve => gitlab.close(() => resolve()));
      await app.close();
      await rm(tmp, { force: true, recursive: true });
    }
  }, 15_000);

  it("returns the actor's current token for a running write task", async () => {
    const { app, get, calls, served, redemptions } = await setup();
    const grant = grantFor();
    const response = await get(grant);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("current-oauth-token");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(calls).toEqual([2017]);
    // Published for redaction before the container ever sees it.
    expect(served).toEqual([[2017, "current-oauth-token"]]);
    expect(redemptions).toEqual([expect.objectContaining({
      reqId: "git-credential-request", event: "git_credential_redeemed", taskId: "task-1",
    })]);
    for (const value of [grant, "current-oauth-token", "owner-a", "authorization"]) {
      expect(JSON.stringify(redemptions)).not.toContain(value);
    }
    await app.close();
  });

  it("does not audit an authorized HEAD with no credential body", async () => {
    const { app, redemptions } = await setup();
    try {
      const response = await app.inject({
        method: "HEAD",
        url: GIT_CREDENTIAL_PATH,
        headers: { authorization: `Bearer ${grantFor()}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("");
      expect(redemptions).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("does not audit a GET that disconnects while OAuth is pending", async () => {
    const authStarted = deferred<void>();
    const authorization = deferred<ActorWriteAuthUser>();
    const responseClosed = deferred<void>();
    const tokenServed = deferred<void>();
    const { app, redemptions } = await setup({
      authenticate: () => {
        authStarted.resolve();
        return authorization.promise;
      },
      onResponseClose: responseClosed.resolve,
      onTokenServed: tokenServed.resolve,
    });
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const request = httpGet(new URL(GIT_CREDENTIAL_PATH, origin), { headers: { authorization: `Bearer ${grantFor()}` } });
      request.on("error", () => {});
      await authStarted.promise;
      request.destroy();
      await responseClosed.promise;
      authorization.resolve(user());
      await tokenServed.promise;
      expect(redemptions).toEqual([]);
    } finally {
      authorization.resolve(user());
      await app.close();
    }
  });

  it("serves the credential even when the audit logger throws", async () => {
    const { app, get } = await setup({ loggerUnavailable: true });
    const response = await get(grantFor());
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("current-oauth-token");
    await app.close();
  });

  it("uses the approval actor when there is one", async () => {
    const task = { ...runningFix, triggerActor: { gitlabUserId: 1 }, approvalActor: actor } as unknown as Task;
    const { app, get } = await setup({ task });
    expect((await get(grantFor())).statusCode).toBe(200);
    expect((await get(grantFor(1))).statusCode).toBe(403);
    await app.close();
  });

  it("rejects missing, forged and foreign-key grants without touching GitLab", async () => {
    const { app, get, calls, redemptions } = await setup();
    expect((await get()).statusCode).toBe(401);
    expect((await get("ci-agent-git-forged")).statusCode).toBe(401);
    expect((await get(issueGitCredentialGrant({ taskId: "task-1", gitlabUserId: 2017, runOwner: "owner-a", now }, otherKey))).statusCode).toBe(401);
    expect(calls).toEqual([]);
    expect(redemptions).toEqual([]);
    await app.close();
  });

  it("refuses once the task stopped running, for read-only tasks, unknown tasks and other users", async () => {
    for (const task of [
      { ...runningFix, status: "COMPLETED" },
      { ...runningFix, trigger: "MR_UPDATED_REVIEW" },
      // Writes to the repo, but the server pushes it; the container never needs the token.
      { ...runningFix, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION" },
      { ...runningFix, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" },
      // Reclaimed by another worker after the lease lapsed: the old run's grant must die.
      { ...runningFix, runOwner: "owner-b" },
      { ...runningFix, runClaimUntil: new Date(now.getTime() - 1).toISOString() },
    ] as unknown as Task[]) {
      const { app, get, calls } = await setup({ task });
      expect((await get(grantFor())).statusCode).toBe(403);
      expect(calls).toEqual([]);
      await app.close();
    }
    const { app, get } = await setup();
    expect((await get(grantFor(2017, "task-2"))).statusCode).toBe(403);
    expect((await get(grantFor(80))).statusCode).toBe(403);
    await app.close();
  });

  it("re-checks the run after the GitLab round trip and serves nothing if it changed", async () => {
    for (const taskAfterAuth of [
      { ...runningFix, runOwner: "owner-b" },
      { ...runningFix, status: "FAILED" },
    ] as unknown as Task[]) {
      const { app, get, served, redemptions } = await setup({ taskAfterAuth });
      const response = await get(grantFor());
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain("current-oauth-token");
      expect(served).toEqual([]);
      expect(redemptions).toEqual([]);
      await app.close();
    }
  });

  it("maps missing OAuth or scope to 403 and an auth outage to 503", async () => {
    let result = await setup({ authenticate: async () => undefined });
    expect((await result.get(grantFor())).statusCode).toBe(403);
    expect(result.redemptions).toEqual([]);
    await result.app.close();
    result = await setup({ authenticate: async () => user({ scopes: ["read_user"] }) });
    expect((await result.get(grantFor())).statusCode).toBe(403);
    expect(result.redemptions).toEqual([]);
    await result.app.close();
    result = await setup({ authenticate: async () => { throw new Error("gitlab down"); } });
    expect((await result.get(grantFor())).statusCode).toBe(503);
    expect(result.redemptions).toEqual([]);
    await result.app.close();
  });

  it("is not registered without an encryption key", async () => {
    const app = Fastify();
    registerGitCredentialRoute(app, {
      key: undefined,
      getTask: async () => runningFix,
      authenticateUserId: async () => user(),
      hasWriteScope: () => true,
    });
    await app.ready();
    expect((await app.inject({ method: "GET", url: GIT_CREDENTIAL_PATH })).statusCode).toBe(404);
    await app.close();
  });
});

describe("actor token feed", () => {
  it("delivers to subscribers of that user only, until they unsubscribe", () => {
    const feed = createActorTokenFeed();
    const seen: string[] = [];
    const other: string[] = [];
    const stop = feed.subscribe(2017, (token) => seen.push(token));
    feed.subscribe(80, (token) => other.push(token));
    feed.publish(2017, "t1");
    stop();
    feed.publish(2017, "t2");
    expect(seen).toEqual(["t1"]);
    expect(other).toEqual([]);
  });
});
