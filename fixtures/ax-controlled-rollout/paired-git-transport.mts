import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { TaskStore } from "../../apps/server/src/store.ts";
import type { AxOAuthSessions } from "../../apps/server/src/runtime/ax/session/oauth.ts";
import { readSessionGitTransportGrant, sessionGitRepositories } from "../../apps/server/src/git-credential-grant.ts";
import { hasWriteScope, type GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";

export const pairedGitPrefix = "/fixture/paired-session-git";

/** Disposable smart HTTP endpoint reached through the fixture's existing Git Service. */
export async function startPairedGitTransport(input: { hostGitLab: string; host: string; key: Buffer;
  store: Pick<TaskStore, "getTask">; auth: GitLabUserAuth; runtime: AxOAuthSessions }) {
  const upstream = new URL(input.hostGitLab);
  assert(upstream.protocol === "http:" && upstream.hostname === "127.0.0.1" && upstream.port);
  let reads = 0, writes = 0;
  async function handle(incoming: IncomingMessage, outgoing: ServerResponse) {
    const url = new URL(incoming.url ?? "/", upstream);
    if (!url.pathname.startsWith(`${pairedGitPrefix}/`)) return outgoing.writeHead(404).end();
    const match = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\.git\/(info\/refs|git-(?:upload|receive)-pack)$/.exec(url.pathname.slice(pairedGitPrefix.length + 1));
    if (!match) return outgoing.writeHead(404).end();
    const [, repository, command] = match;
    const service = command === "info/refs" && incoming.method === "GET" ? url.searchParams.get("service")
      : incoming.method === "POST" && !url.search ? command : undefined;
    if (service !== "git-upload-pack" && service !== "git-receive-pack") return outgoing.writeHead(404).end();
    const write = service === "git-receive-pack";
    const authHeader = incoming.headers.authorization;
    const basic = typeof authHeader === "string" && authHeader.length <= 6144 && /^Basic [A-Za-z0-9+/]+=*$/.test(authHeader)
      ? Buffer.from(authHeader.slice(6), "base64").toString("utf8") : "";
    const grant = basic.startsWith("oauth2:") ? readSessionGitTransportGrant(basic.slice(7), input.key, new Date()) : undefined;
    if (!grant) return outgoing.writeHead(401, { "www-authenticate": 'Basic realm="Paired AX fixture"' }).end();
    const task = await input.store.getTask(grant.taskId);
    const repositories = task ? sessionGitRepositories(task) : [];
    if (!task || task.project.id !== grant.projectId || !grant.repositories.includes(repository!) ||
        !repositories.every(path => grant.repositories.includes(path)) || repositories.length !== grant.repositories.length ||
        !await input.runtime.isGitTransportGrantLive(grant, write)) return outgoing.writeHead(403).end();
    const user = await input.auth.authenticateUserId(grant.gitlabUserId);
    if (user?.id !== grant.gitlabUserId || (write && !hasWriteScope(user)) ||
        !await input.auth.hasProjectAccess(user, grant.projectId, 30) ||
        !await input.runtime.isGitTransportGrantLive(grant, write)) return outgoing.writeHead(403).end();

    const target = new URL(`/${repository}.git/${command}${command === "info/refs" ? `?service=${service}` : ""}`, upstream);
    const headers: Record<string, string> = { authorization: `Basic ${Buffer.from(`oauth2:${user.accessToken}`).toString("base64")}`,
      "x-fixture-owned-git": "paired" };
    for (const name of ["git-protocol", "content-type", "content-length"]) {
      const value = incoming.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const forwarded = request(target, { method: incoming.method, headers, timeout: 30_000 }, response => {
      const status = response.statusCode ?? 502;
      if (status !== 200) {
        response.resume();
        outgoing.writeHead(status === 403 || status === 404 ? status : 502).end();
        return;
      }
      if (!write) reads++;
      else if (incoming.method === "POST") writes++;
      outgoing.writeHead(200, { "content-type": response.headers["content-type"] ?? "application/octet-stream" });
      response.pipe(outgoing);
    });
    forwarded.on("error", () => outgoing.destroy());
    forwarded.on("timeout", () => forwarded.destroy());
    incoming.on("error", () => forwarded.destroy());
    outgoing.on("close", () => forwarded.destroy());
    incoming.pipe(forwarded);
  }
  const server = createServer((incoming, outgoing) => {
    void handle(incoming, outgoing).catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(502).end();
      else outgoing.destroy();
    });
  });
  server.listen(0, input.host);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return { port: address.port, evidence: () => ({ reads, writes }), close: () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }) };
}
