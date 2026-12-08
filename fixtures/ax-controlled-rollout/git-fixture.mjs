import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request as forwardRequest } from "node:http";
import { basename, join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

const root = "/tmp/git-fixture";
const working = join(root, "working");
const repositories = join(root, "repositories");
const projectPath = "synthetic/project";
const origin = "http://git-fixture.ax-controlled-rollout.svc.cluster.local:8080";
const route = `/${projectPath}.git`;
const pairedGitPrefix = "/fixture/paired-session-git";
const pairedHost = process.env.FIXTURE_SESSION_BRIDGE_HOST;
const localConnection = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
let pairedPort;
const ownedGit = { reads: 0, writes: 0 };
const env = { PATH: process.env.PATH, HOME: root,
  GIT_AUTHOR_NAME: "Synthetic Fixture", GIT_AUTHOR_EMAIL: "synthetic@example.com",
  GIT_COMMITTER_NAME: "Synthetic Fixture", GIT_COMMITTER_EMAIL: "synthetic@example.com",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("/usr/bin/git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
mkdirSync(working, { recursive: true, mode: 0o700 });
mkdirSync(join(repositories, "synthetic"), { recursive: true, mode: 0o700 });
git(working, "init", "-b", "main");
writeFileSync(join(working, "example.ts"), "export const value = 1;\n");
git(working, "add", "example.ts");
git(working, "commit", "-m", "Synthetic base");
const base = git(working, "rev-parse", "HEAD");
git(working, "switch", "-c", "fixture-change");
writeFileSync(join(working, "example.ts"), "export const value = 2;\n");
git(working, "add", "example.ts");
git(working, "commit", "-m", "Synthetic change");
const head = git(working, "rev-parse", "HEAD");
const bare = join(repositories, route.slice(1));
git(working, "clone", "--bare", working, bare);
if (pairedHost) git(bare, "config", "http.receivepack", "true");
git(bare, "update-ref", "refs/merge-requests/1/head", head);
git(bare, "update-ref", "refs/merge-requests/2/head", head);
git(bare, "update-ref", "refs/merge-requests/3/head", head);
if (process.env.FIXTURE_NATIVE_WEBTTY === "1") git(bare, "config", "http.receivepack", "true");
const file = "example.ts";
const diff = git(working, "diff", base, head, "--", file);
const project = { id: 123, name: basename(projectPath), path_with_namespace: projectPath, web_url: `${origin}/${projectPath}`,
  http_url_to_repo: `${origin}${route}`, default_branch: "main" };
const mr = { id: 1001, iid: 1, project_id: 123, source_project_id: 123, target_project_id: 123, state: "opened",
  title: "Synthetic controlled rollout", description: "Synthetic one-turn fixture", source_branch: "fixture-change", target_branch: "main",
  sha: head, diff_refs: { base_sha: base, start_sha: base, head_sha: head }, web_url: `${project.web_url}/-/merge_requests/1` };
const changes = [{ old_path: file, new_path: file, new_file: false, renamed_file: false, deleted_file: false, diff }];
const claudeMr = { ...mr, iid: 2, title: "Synthetic Claude terminal source", web_url: `${project.web_url}/-/merge_requests/2` };
const ordinaryMr = { ...mr, id: 1003, iid: 3, title: "Synthetic ordinary review template source", web_url: `${project.web_url}/-/merge_requests/3` };
const supplied = new Map([
  ["/receipt", { project, mergeRequest: mr, head, base }],
  ["/api/v4/projects/123", project],
  ["/api/v4/users/1", { id: 1, username: "fixture", state: "active" }],
  ["/api/v4/projects/123/merge_requests/1", mr],
  ["/api/v4/projects/123/merge_requests/1/diffs", changes],
  ["/api/v4/projects/123/merge_requests/1/changes", { ...mr, changes }],
  ["/api/v4/projects/123/merge_requests/1/notes", []],
  ["/api/v4/projects/123/merge_requests/1/discussions", []],
  ["/api/v4/projects/123/merge_requests/2", claudeMr],
  ["/api/v4/projects/123/merge_requests/2/diffs", changes],
  ["/api/v4/projects/123/merge_requests/2/changes", { ...claudeMr, changes }],
  ["/api/v4/projects/123/merge_requests/2/notes", []],
  ["/api/v4/projects/123/merge_requests/2/discussions", []],
  ["/api/v4/projects/123/merge_requests/3", ordinaryMr],
  ["/api/v4/projects/123/merge_requests/3/diffs", changes],
  ["/api/v4/projects/123/merge_requests/3/changes", { ...ordinaryMr, changes }],
  ["/api/v4/projects/123/merge_requests/3/notes", []],
  ["/api/v4/projects/123/merge_requests/3/discussions", []],
  ["/api/v4/projects/123/repository/branches/fixture-change", { name: "fixture-change", commit: { id: head } }],
  ["/api/v4/projects/123/members/all/1", { id: 1, username: "fixture", access_level: 40 }],
]);

// This project shares only the fixed read-only Git fixture, not the rollout assignment.
const unlistedPath = "synthetic/unlisted";
const unlisted = { ...project, id: 457, name: basename(unlistedPath), path_with_namespace: unlistedPath,
  web_url: `${origin}/${unlistedPath}` };
const unlistedMr = { ...mr, project_id: 457, source_project_id: 457, target_project_id: 457,
  web_url: `${unlisted.web_url}/-/merge_requests/1` };
for (const [endpoint, data] of supplied) {
  if (endpoint.startsWith("/api/v4/projects/123")) {
    supplied.set(endpoint.replace("/projects/123", "/projects/457"), data === project ? unlisted :
      data === mr ? unlistedMr : endpoint.endsWith("/changes") ? { ...unlistedMr, changes } : data);
  }
}

const fixtureOauthUsers = new Map([
  ["owner", { id: 1, username: "fixture", state: "active" }],
  ["other", { id: 2, username: "fixture-other", state: "active" }],
]);
const fixtureOauthCodes = new Map();
const fixtureOauthRefreshes = new Map();
const refreshedAccessTokens = new Map();
const gitRotationReceipt = { fetched: 0, pushed: 0 };
let accessRevoked = false;
let latestOwnerAccess;
let sessionBackends;
const sessionBridgeHost = process.env.FIXTURE_SESSION_BRIDGE_HOST;
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const modelRoutes = new Set(["/proxy/copilot/models", "/proxy/copilot/v1/models",
  "/proxy/copilot/responses", "/proxy/copilot/v1/responses"]);
const isPort = value => Number.isInteger(value) && value > 1024 && value <= 65535;
const reviewNoteReceipts = new Map([
  [1, { count: 0, taskLink: null, completed: false }],
  [3, { count: 0, taskLink: null, completed: false }],
]);
const diffVersion = { id: 1, merge_request_id: mr.id, head_commit_sha: head, created_at: new Date().toISOString() };
const bot = { id: 3, username: "dev-agent-bot", state: "active" };
const canonicalNotes = new Map();
let lastNoteId = 12347;
const askReceipt = { created: 0, updated: 0, answer: "" };
const oauthJson = (reply, status, value) =>
  reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

createServer(async (request, reply) => {
  const url = new URL(request.url, origin);
  if (process.env.FIXTURE_NATIVE_WEBTTY === "1") {
    if (request.method === "POST" && url.pathname === "/fixture/session-backends") {
      if (!sessionBridgeHost || !loopback.has(request.socket.remoteAddress) || sessionBackends) return reply.writeHead(403).end();
      let data = "";
      for await (const chunk of request) {
        data += chunk;
        if (data.length > 128) return reply.writeHead(413).end();
      }
      let proposed;
      try { proposed = JSON.parse(data); } catch { return reply.writeHead(400).end(); }
      if (!isPort(proposed?.git) || !isPort(proposed?.model) || proposed.git === proposed.model) return reply.writeHead(400).end();
      sessionBackends = proposed;
      return reply.writeHead(204).end();
    }
    const gitExchange = request.method === "GET" && url.pathname === "/proxy/git-credential" && !url.search;
    const modelExchange = ["GET", "POST"].includes(request.method) && modelRoutes.has(url.pathname);
    if (sessionBackends && (gitExchange || modelExchange)) {
      const forward = forwardRequest({ hostname: sessionBridgeHost, port: gitExchange ? sessionBackends.git : sessionBackends.model,
        method: request.method, path: url.pathname + url.search, timeout: 30_000, headers: request.headers }, upstream => {
        reply.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(reply);
      });
      forward.on("error", () => reply.destroy());
      forward.on("timeout", () => forward.destroy());
      request.on("error", () => forward.destroy());
      request.pipe(forward);
      return;
    }
    if (request.method === "POST" && url.pathname === "/fixture/paired-git-port") {
      if (!pairedHost || pairedPort || !localConnection.has(request.socket.remoteAddress)) return reply.writeHead(403).end();
      let suppliedPort = "";
      for await (const chunk of request) {
        suppliedPort += chunk.toString();
        if (suppliedPort.length > 5) return reply.writeHead(413).end();
      }
      if (!/^\d{4,5}$/.test(suppliedPort) || Number(suppliedPort) < 1024 || Number(suppliedPort) > 65535) return reply.writeHead(400).end();
      pairedPort = Number(suppliedPort);
      return reply.writeHead(204).end();
    }
    if (pairedPort && url.pathname.startsWith(`${pairedGitPrefix}/`)) {
      const forward = forwardRequest({ hostname: pairedHost, port: pairedPort, method: request.method,
        path: url.pathname + url.search, timeout: 30_000, headers: request.headers }, response => {
        reply.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(reply);
      });
      forward.on("error", () => reply.destroy());
      forward.on("timeout", () => forward.destroy());
      request.on("error", () => forward.destroy());
      reply.on("close", () => forward.destroy());
      request.pipe(forward);
      return;
    }
    if (request.method === "GET" && url.pathname === "/fixture/paired-git-result") {
      let published = false;
      try { published = git(bare, "rev-parse", "refs/heads/paired-session-git-proof") === head; } catch { /* No published ref yet. */ }
      return oauthJson(reply, 200, { ...ownedGit, published });
    }
    const noteRoute = /^\/api\/v4\/projects\/123\/merge_requests\/([123])\/notes(?:\/([1-9]\d*))?$/.exec(url.pathname);
    if (noteRoute && request.method === "GET" && noteRoute[2]) {
      const note = canonicalNotes.get(Number(noteRoute[2]));
      return note?.noteable_iid === Number(noteRoute[1]) ? oauthJson(reply, 200, note) : reply.writeHead(404).end();
    }
    if (noteRoute && (request.method === "POST" || request.method === "PUT")) {
      const actingBot = request.headers["private-token"] === "synthetic-gitlab-key";
      const actorKey = /^Bearer fixture-oauth-(owner|other)$/.exec(request.headers.authorization ?? "")?.[1];
      const actor = actingBot ? bot : fixtureOauthUsers.get(actorKey);
      if (!actor) return reply.writeHead(403).end();
      let bytes = 0;
      const fragments = [];
      for await (const fragment of request) {
        bytes += fragment.length;
        if (bytes > 64 * 1024) return reply.writeHead(413).end();
        fragments.push(fragment);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(fragments).toString("utf8")).body; }
      catch { return reply.writeHead(400).end(); }
      if (typeof body !== "string") return reply.writeHead(400).end();
      if (request.method === "PUT") {
        const note = canonicalNotes.get(Number(noteRoute[2]));
        if (!actingBot || note?.author.id !== bot.id || note.noteable_iid !== Number(noteRoute[1])) return reply.writeHead(403).end();
        if (note.kind === "ask") { askReceipt.updated++; askReceipt.answer = body; }
        if (note.kind === "review") {
          const receipt = reviewNoteReceipts.get(note.noteable_iid);
          receipt.completed = body.includes("CI Agent 任务已完成");
        }
        note.body = body;
        return oauthJson(reply, 200, note);
      }
      if (url.pathname.endsWith("/2/notes")) return oauthJson(reply, 201, { id: 12346, body: "Synthetic Claude review note" });
      const targetMr = Number(noteRoute[1]) === ordinaryMr.iid ? ordinaryMr : mr;
      const shape = { body, author: actor, system: false, internal: false, project_id: 123,
        noteable_iid: targetMr.iid, noteable_id: targetMr.id, noteable_type: "MergeRequest", created_at: new Date().toISOString() };
      if (!actingBot || body.includes("trigger=SESSION_ASK")) {
        const note = { ...shape, id: ++lastNoteId, kind: actingBot ? "ask" : "owner" };
        canonicalNotes.set(note.id, note);
        if (actingBot) askReceipt.created++;
        return oauthJson(reply, 201, note);
      }
      const reviewNoteReceipt = reviewNoteReceipts.get(targetMr.iid);
      reviewNoteReceipt.count++;
      reviewNoteReceipt.taskLink = /http:\/\/127[.]0[.]0[.]1\/\?task=([a-f0-9-]{36})/.exec(body)?.[1] ?? null;
      reviewNoteReceipt.completed = body.includes("CI Agent 任务已完成");
      const original = targetMr.iid === 1 ? 12345 : 12347;
      const id = reviewNoteReceipt.count === 1 ? original : ++lastNoteId;
      if (reviewNoteReceipt.count === 1) canonicalNotes.set(id, { ...shape, id, kind: "review" });
      return oauthJson(reply, 201, { id, body });
    }
    if (request.method === "GET" && url.pathname === "/fixture/rotation-git") {
      let published = false;
      try { published = git(bare, "rev-parse", "refs/heads/session-oauth-proof") === head; } catch { /* Push not received. */ }
      return oauthJson(reply, 200, { ...gitRotationReceipt, published });
    }
    if (request.method === "POST" && url.pathname === "/fixture/rotation-revoke") {
      accessRevoked = true;
      return reply.writeHead(204).end();
    }
    if (accessRevoked && request.headers.authorization?.startsWith("Bearer ") &&
        /^\/api\/v4\/projects\/123(?:\/members\/all\/1)?$/.test(url.pathname)) {
      return reply.writeHead(403).end();
    }
    if (request.method === "GET" && url.pathname === "/api/v4/projects/123/merge_requests/1/versions") return oauthJson(reply, 200, [diffVersion]);
    if (request.method === "GET" && url.pathname === "/api/v4/projects/123/merge_requests/3/versions") {
      return oauthJson(reply, 200, [{ ...diffVersion, merge_request_id: ordinaryMr.id }]);
    }
    if (request.method === "GET" && url.pathname === "/fixture/ask-note") return oauthJson(reply, 200, askReceipt);
    if (request.method === "GET" && url.pathname === "/fixture/review-note") {
      return oauthJson(reply, 200, reviewNoteReceipts.get(Number(url.searchParams.get("iid") ?? 1)));
    }
    if (request.method === "GET" && url.pathname === "/oauth/authorize") {
      const username = url.searchParams.get("fixture_user");
      const callback = new URL(url.searchParams.get("redirect_uri") ?? origin);
      const challenge = url.searchParams.get("code_challenge");
      const state = url.searchParams.get("state");
      const callbackHost = callback.hostname === "127.0.0.1" || callback.hostname === sessionBridgeHost;
      if (!fixtureOauthUsers.has(username) || !callbackHost || callback.protocol !== "http:" ||
          callback.pathname !== "/api/auth/gitlab/callback" || !callback.port || callback.username || callback.password ||
          url.searchParams.get("client_id") !== "fixture-session-client" ||
          url.searchParams.get("code_challenge_method") !== "S256" || !challenge || !state) return reply.writeHead(400).end();
      const code = randomUUID();
      fixtureOauthCodes.set(code, { username, challenge, callback: callback.href });
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", state);
      return reply.writeHead(302, { location: callback.href }).end();
    }
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      let body = "";
      for await (const fragment of request) {
        body += fragment.toString();
        if (body.length > 4096) return reply.writeHead(413).end();
      }
      const fields = new URLSearchParams(body);
      if (fields.get("client_id") !== "fixture-session-client" || fields.get("client_secret") !== "fixture-session-secret") {
        return oauthJson(reply, 400, { error: "invalid_grant" });
      }
      if (fields.get("grant_type") === "refresh_token") {
        const refresh = fields.get("refresh_token");
        const receipt = fixtureOauthRefreshes.get(refresh);
        if (!receipt || fields.get("redirect_uri") !== receipt.callback) return oauthJson(reply, 400, { error: "invalid_grant" });
        fixtureOauthRefreshes.delete(refresh);
        const accessToken = `fixture-oauth-rotated-${randomUUID()}`;
        const refreshToken = `fixture-refresh-rotated-${randomUUID()}`;
        refreshedAccessTokens.set(accessToken, receipt.username);
        if (receipt.username === "owner") latestOwnerAccess = accessToken;
        fixtureOauthRefreshes.set(refreshToken, receipt);
        return oauthJson(reply, 200, { access_token: accessToken, refresh_token: refreshToken,
          expires_in: 1800, scope: "api write_repository" });
      }
      const code = fields.get("code");
      const receipt = fixtureOauthCodes.get(code);
      fixtureOauthCodes.delete(code);
      if (!receipt || fields.get("grant_type") !== "authorization_code" || fields.get("redirect_uri") !== receipt.callback ||
          createHash("sha256").update(fields.get("code_verifier") ?? "").digest("base64url") !== receipt.challenge)
        return oauthJson(reply, 400, { error: "invalid_grant" });
      fixtureOauthRefreshes.set(`fixture-refresh-${receipt.username}`, receipt);
      return oauthJson(reply, 200, { access_token: `fixture-oauth-${receipt.username}`,
        refresh_token: `fixture-refresh-${receipt.username}`, expires_in: 1800, scope: "api write_repository" });
    }
    if (request.method === "GET" && url.pathname === "/api/v4/user") {
      if (request.headers["private-token"] === "synthetic-gitlab-key") return oauthJson(reply, 200, bot);
      const authorization = request.headers.authorization ?? "";
      const user = /^Bearer fixture-oauth-(owner|other)$/.exec(authorization)?.[1] ?? refreshedAccessTokens.get(authorization.slice(7));
      if (!authorization.startsWith("Bearer ") || !user) return oauthJson(reply, 401, { error: "fixture identity required" });
      return oauthJson(reply, 200, fixtureOauthUsers.get(user));
    }
    if (request.method === "GET" && url.pathname === "/api/v4/projects/123/members/all/2") {
      return oauthJson(reply, 200, { id: 2, username: "fixture-other", access_level: 40 });
    }
  }
  if (request.method === "GET" && supplied.has(url.pathname)) {
    return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(supplied.get(url.pathname)));
  }
  const info = request.method === "GET" && url.pathname === `${route}/info/refs`;
  const uploadPack = info && url.searchParams.get("service") === "git-upload-pack" ||
    request.method === "POST" && url.pathname === `${route}/git-upload-pack`;
  const receivePack = process.env.FIXTURE_NATIVE_WEBTTY === "1" &&
    (info && url.searchParams.get("service") === "git-receive-pack" ||
      request.method === "POST" && url.pathname === `${route}/git-receive-pack`);
  if (!uploadPack && !receivePack) return reply.writeHead(404).end();
  const owner = request.headers.authorization === `Basic ${Buffer.from("oauth2:fixture-oauth-owner").toString("base64")}`;
  const other = request.headers.authorization === `Basic ${Buffer.from("oauth2:fixture-oauth-other").toString("base64")}`;
  if (process.env.FIXTURE_NATIVE_WEBTTY === "1" && localConnection.has(request.socket.remoteAddress) && (owner || other)) {
    if (receivePack && !owner) return reply.writeHead(403).end();
    if (uploadPack) ownedGit.reads++;
    if (receivePack && request.method === "POST") ownedGit.writes++;
  } else {
    const proof = latestOwnerAccess && !accessRevoked &&
      request.headers.authorization === `Basic ${Buffer.from(`oauth2:${latestOwnerAccess}`).toString("base64")}`;
    if ((receivePack || (uploadPack && latestOwnerAccess)) && !proof) {
      return reply.writeHead(401, { "www-authenticate": 'Basic realm="Synthetic AX owner"' }).end();
    }
    if (proof && uploadPack && info) gitRotationReceipt.fetched++;
    if (proof && receivePack && request.method === "POST") gitRotationReceipt.pushed++;
  }
  const child = spawn("/usr/bin/git", ["http-backend"], { env: { ...env, REQUEST_METHOD: request.method,
    GIT_PROJECT_ROOT: repositories, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
    CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: request.headers["content-length"] ?? "",
    HTTP_GIT_PROTOCOL: request.headers["git-protocol"] ?? "" }, stdio: ["pipe", "pipe", "ignore"] });
  child.on("error", () => reply.destroy());
  child.stdin.on("error", () => reply.destroy());
  request.pipe(child.stdin);
  let header = Buffer.alloc(0);
  child.stdout.on("data", chunk => {
    if (reply.headersSent) return reply.write(chunk);
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf("\r\n\r\n");
    if (end === -1) {
      if (header.length > 8192) child.kill();
      return;
    }
    for (const line of header.subarray(0, end).toString().split("\r\n")) {
      const colon = line.indexOf(":");
      assert(colon > 0, "Invalid synthetic git CGI header");
      const name = line.slice(0, colon), value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") reply.statusCode = Number(value.split(" ")[0]);
      else reply.setHeader(name, value);
    }
    reply.write(header.subarray(end + 4));
  });
  child.once("close", code => { if (code !== 0 && !reply.headersSent) reply.writeHead(500); reply.end(); });
}).listen(8080, "0.0.0.0");
