import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

export async function startIssueGitLab(root: string, includeMergeRequest = false, mergeRequestIid = 1, bindHost = "127.0.0.1", rebase = false, issueIid = 7) {
  const route = "/synthetic/project.git";
  const bare = join(root, route);
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", cwd: root }).trim();
  git("init", "-b", "main");
  await writeFile(join(root, "seed.txt"), "synthetic repository\n");
  git("add", "seed.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-m", "Seed the synthetic repository");
  const base = git("rev-parse", "HEAD");
  if (includeMergeRequest) {
    git("checkout", "-b", "feature");
    await writeFile(join(root, "seed.txt"), "synthetic review change\n");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-am", "Change the synthetic repository");
    git("checkout", "main");
  }
  if (rebase) {
    await writeFile(join(root, "target-only.txt"), "target-only change\n");
    git("add", "target-only.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-m", "Advance the rebase target");
  }
  const targetHead = git("rev-parse", "main");
  const head = includeMergeRequest ? git("rev-parse", "feature") : base;
  git("clone", "--bare", ".", bare);
  git("--git-dir", bare, "config", "http.receivepack", "true");

  const path = "/api/v4/projects/1";
  const drafts: Array<Record<string, unknown>> = [];
  const notes: Array<{ id: number; body: string }> = [];
  const revision = (branch: string) => git("--git-dir", bare, "rev-parse", `refs/heads/${branch}`);
  const mrPath = `${path}/merge_requests/${mergeRequestIid}`;
  let authorizedPushes = 0;
  let origin: string;
  const server = createServer(async (request, reply) => {
    try {
      const url = new URL(request.url!, origin);
      const project = { id: 1, name: "project", path_with_namespace: "synthetic/project",
        default_branch: "main", web_url: `${origin}/synthetic/project`, http_url_to_repo: origin + route };
      const issue = { id: issueIid, iid: issueIid, project_id: 1, title: "E2E issue retry scenario",
        description: "Synthetic Issue", state: "opened", web_url: `${project.web_url}/-/issues/${issueIid}` };
      if (request.method === "GET") {
        const supplied: Record<string, unknown> = {
          [path]: project,
          [`${path}/issues/${issueIid}`]: issue,
          [`${path}/issues/${issueIid}/notes`]: notes,
          [`${path}/merge_requests`]: drafts.filter(draft =>
            draft.source_branch === url.searchParams.get("source_branch") && draft.target_branch === url.searchParams.get("target_branch")),
          [`${path}/members/all/1`]: { id: 1, username: "fixture", access_level: 40 },
          ["/api/v4/users/1"]: { id: 1, username: "fixture", state: "active" },
          ["/api/v4/user"]: { id: 2, username: "fixture-bot" },
        };
        if (includeMergeRequest) {
          const currentHead = rebase ? revision("feature") : head;
          supplied[mrPath] = { id: mergeRequestIid, project_id: 1, iid: mergeRequestIid, title: "Synthetic retained review", state: "opened", sha: currentHead,
            source_branch: "feature", target_branch: "main", source_project_id: 1, target_project_id: 1,
            diff_refs: { head_sha: currentHead, base_sha: base, start_sha: targetHead } };
          for (const resource of ["notes", "discussions", "commits", "versions", "diffs"]) supplied[`${mrPath}/${resource}`] = [];
          if (rebase) {
            supplied[`${mrPath}/notes`] = notes;
            for (const branch of ["feature", "main"]) {
              supplied[`${path}/repository/branches/${branch}`] = { name: branch, commit: { id: revision(branch) },
                can_push: request.headers.authorization === "Bearer synthetic-oauth" };
            }
          }
        }
        if (Object.hasOwn(supplied, url.pathname)) return json(reply, supplied[url.pathname]);
      }
      const notePath = rebase ? `${mrPath}/notes` : `${path}/issues/${issueIid}/notes`;
      if (request.method === "POST" && url.pathname === notePath) {
        const input = await readBody(request);
        assert.equal(typeof input.body, "string");
        const note = { id: 1000 + notes.length, body: input.body as string };
        notes.push(note);
        return json(reply, note, 201);
      }
      if (request.method === "PUT" && url.pathname.startsWith(notePath + "/")) {
        const note = notes.find(entry => url.pathname === notePath + "/" + entry.id);
        if (!note) return reply.writeHead(404).end();
        const input = await readBody(request);
        assert.equal(typeof input.body, "string");
        note.body = input.body as string;
        return json(reply, note);
      }
      if (request.method === "POST" && url.pathname === `${path}/merge_requests`) {
        if (bindHost !== "127.0.0.1") assert.equal(request.headers.authorization, "Bearer synthetic-oauth");
        const input = await readBody(request);
        assert.equal(input.target_branch, "main");
        assert.match(String(input.source_branch), new RegExp(`^ci-agent/issue-${issueIid}-task-[a-f0-9]{8}$`));
        assert.match(String(input.title), /^Draft: /);
        assert.equal(git("--git-dir", bare, "merge-base", head, `refs/heads/${input.source_branch}`), head);
        const draft = { ...input, iid: 1 + drafts.length, web_url: `${project.web_url}/-/merge_requests/${1 + drafts.length}`,
          source_project_id: project.id, target_project_id: project.id,
          sha: git("--git-dir", bare, "rev-parse", `refs/heads/${input.source_branch}`) };
        drafts.push(draft);
        return json(reply, draft, 201);
      }
      const upload = "git-upload-pack", receive = "git-receive-pack";
      const service = url.searchParams.get("service");
      if (request.method === "GET" && url.pathname === `${route}/info/refs` && (service === upload || service === receive) ||
          request.method === "POST" && (url.pathname === `${route}/${upload}` || url.pathname === `${route}/${receive}`)) {
        if (rebase && (service === receive || url.pathname.endsWith("/" + receive))) {
          const authorization = "Basic " + Buffer.from("oauth2:synthetic-oauth").toString("base64");
          if (request.headers.authorization !== authorization) return reply.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' }).end();
          if (request.method === "POST") authorizedPushes += 1;
        }
        return gitHttp(request, reply, root, url);
      }
      reply.writeHead(404).end();
    } catch {
      reply.writeHead(500).end();
    }
  });
  server.listen(0, bindHost);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  origin = `http://${bindHost}:${address.port}`;
  return { origin, head, targetHead, revision, get authorizedPushes() { return authorizedPushes; }, drafts, notes, show: (branch: string, file: string) => git("--git-dir", bare, "show", `${branch}:${file}`),
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    assert(text.length <= 16_384);
  }
  return JSON.parse(text);
}

function json(reply: ServerResponse, body: unknown, status = 200) {
  return reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function gitHttp(request: IncomingMessage, reply: ServerResponse, root: string, url: URL) {
  const child = spawn("git", ["http-backend"], { env: { ...process.env, REQUEST_METHOD: request.method,
    GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
    CONTENT_TYPE: request.headers["content-type"], CONTENT_LENGTH: request.headers["content-length"],
    HTTP_GIT_PROTOCOL: request.headers["git-protocol"] as string | undefined }, stdio: ["pipe", "pipe", "ignore"] });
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
      if (colon <= 0) return child.kill();
      const name = line.slice(0, colon), value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") reply.statusCode = Number(value.split(" ")[0]);
      else reply.setHeader(name, value);
    }
    reply.write(header.subarray(end + 4));
  });
  child.once("close", code => {
    if (code !== 0 && !reply.headersSent) reply.writeHead(500);
    reply.end();
  });
}
