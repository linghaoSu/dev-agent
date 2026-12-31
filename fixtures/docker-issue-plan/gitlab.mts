import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

/** Exercise the same HTTPS-only Git verification as production. Trust only this ephemeral loopback fixture. */
export async function commitsTls(root: string) {
  const key = join(root, ".git/fixture-key.pem"), cert = join(root, ".git/fixture.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
    { stdio: "ignore" });
  const options = { key: await readFile(key), cert: await readFile(cert, "utf8") };
  const previous = getCACertificates("default"), gitCa = process.env.GIT_SSL_CAINFO;
  setDefaultCACertificates([...previous, options.cert]);
  process.env.GIT_SSL_CAINFO = cert;
  return { options, restore() {
    setDefaultCACertificates(previous);
    if (gitCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = gitCa;
  } };
}

export async function startIssueGitLab(
  root: string,
  includeMergeRequest = false,
  mergeRequestIid = 1,
  bindHost = "127.0.0.1",
  rebaseMode: boolean | "fork" | "stale-fork" | "commits" = false,
  issueIid = 7,
  secure = false,
) {
  const rebase = Boolean(rebaseMode);
  const staleFork = rebaseMode === "stale-fork";
  const forkRebase = rebaseMode === "fork" || staleFork || rebaseMode === "commits";
  const route = "/synthetic/project.git";
  const sourceRoute = forkRebase ? "/synthetic/fork.git" : route;
  const bare = join(root, route);
  const sourceBare = join(root, sourceRoute);
  const sourceProjectId = forkRebase ? 2 : 1;
  const sourceProjectPath = forkRebase ? "synthetic/fork" : "synthetic/project";
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", cwd: root }).trim();
  git("init", "-b", "main");
  await writeFile(join(root, "seed.txt"), "synthetic repository\n");
  git("add", "seed.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-m", "Seed the synthetic repository");
  const base = git("rev-parse", "HEAD");
  if (includeMergeRequest) {
    git("checkout", "-b", "feature");
    if (rebaseMode === "commits") {
      await writeFile(join(root, "seed.txt"), "synthetic first change\n");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-am", "wip");
    }
    await writeFile(join(root, "seed.txt"), "synthetic review change\n");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-am", "Change the synthetic repository");
    git("checkout", "main");
  }
  if (forkRebase) {
    git("clone", "--bare", ".", sourceBare);
    git("--git-dir", sourceBare, "config", "http.receivepack", "true");
  }
  if (rebase) {
    await writeFile(join(root, "target-only.txt"), "target-only change\n");
    git("add", "target-only.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-m", "Advance the rebase target");
  }
  const targetHead = git("rev-parse", "main");
  const head = includeMergeRequest ? git("rev-parse", "feature") : base;
  const concurrentHead = staleFork
    ? git("--git-dir", sourceBare, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
      "commit-tree", `${head}^{tree}`, "-p", head, "-m", "Advance the source branch before push")
    : undefined;
  git("clone", "--bare", ".", bare);
  git("--git-dir", bare, "config", "http.receivepack", "true");
  if (!includeMergeRequest) git("--git-dir", bare, "config", "core.logAllRefUpdates", "true");

  const path = "/api/v4/projects/1";
  const drafts: Array<Record<string, unknown>> = [];
  const notes: Array<{ id: number; body: string }> = [];
  const targetRevision = (branch: string) => git("--git-dir", bare, "rev-parse", `refs/heads/${branch}`);
  const revision = (branch: string) => branch === "feature"
    ? git("--git-dir", sourceBare, "rev-parse", `refs/heads/${branch}`) : targetRevision(branch);
  const mrPath = `${path}/merge_requests/${mergeRequestIid}`;
  let authorizedPushes = 0;
  let sourceMoved = false;
  let origin: string;
  let beforeReceive: (() => Promise<void>) | undefined;
  let interrupt: ((write: "push" | "draft") => Promise<void>) | undefined;
  const issueEvents: string[] = [];
  const handle = async (request: IncomingMessage, reply: ServerResponse) => {
    try {
      const url = new URL(request.url!, origin);
      const project = { id: 1, name: "project", path_with_namespace: "synthetic/project",
        default_branch: "main", web_url: `${origin}/synthetic/project`, http_url_to_repo: origin + route };
      const sourceProject = { ...project, id: sourceProjectId, name: "fork", path_with_namespace: sourceProjectPath,
        web_url: `${origin}/${sourceProjectPath}`, http_url_to_repo: origin + sourceRoute };
      const issue = { id: issueIid, iid: issueIid, project_id: 1, title: "E2E issue retry scenario", updated_at: "2026-01-01T00:00:00Z",
        description: "Synthetic Issue", state: "opened", web_url: `${project.web_url}/-/issues/${issueIid}` };
      if (request.method === "GET") {
        if (!includeMergeRequest && url.pathname.startsWith(`${path}/repository/branches/`)) {
          const name = decodeURIComponent(url.pathname.slice(`${path}/repository/branches/`.length));
          if (name === "main" || /^ci-agent\/issue-\d+-task-[a-f0-9]{8}$/.test(name)) {
            if (name !== "main") issueEvents.push("read-head");
            const id = git("--git-dir", bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${name}`);
            if (!id) return reply.writeHead(404).end();
            return json(reply, { name, commit: { id } });
          }
        }
        if (!includeMergeRequest && url.pathname === `${path}/merge_requests`) issueEvents.push("read-draft");
        if (!includeMergeRequest && drafts.length) {
          const draft = drafts[0]!;
          const sha = String(draft.sha);
          if (url.pathname === mrPath) return json(reply, { ...draft, state: "opened" });
          if (url.pathname === `${path}/repository/commits/${sha}`) {
            return json(reply, { id: sha, parent_ids: git("--git-dir", bare, "show", "-s", "--format=%P", sha).split(" ") });
          }
          if (url.pathname === `${path}/repository/compare` && url.searchParams.get("from") === base && url.searchParams.get("to") === sha) {
            const files = git("--git-dir", bare, "diff", "--name-only", base, sha).split("\n").filter(Boolean);
            return json(reply, { diffs: files.map(file => ({ old_path: file, new_path: file })) });
          }
        }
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
        if (forkRebase) {
          supplied["/api/v4/projects/2"] = sourceProject;
          supplied["/api/v4/projects/2/members/all/1"] = { id: 1, username: "fixture", access_level: 40 };
        }
        if (includeMergeRequest) {
          const currentHead = rebase ? revision("feature") : head;
          supplied[mrPath] = { id: mergeRequestIid, project_id: 1, iid: mergeRequestIid, title: "Synthetic retained review", state: "opened", sha: currentHead,
            source_branch: "feature", target_branch: "main", source_project_id: sourceProjectId, target_project_id: 1,
            diff_refs: { head_sha: currentHead, base_sha: base, start_sha: targetHead } };
          for (const resource of ["notes", "discussions", "commits", "versions", "diffs"]) supplied[`${mrPath}/${resource}`] = [];
          if (rebase) {
            supplied[`${mrPath}/notes`] = notes;
            const sourcePath = `/api/v4/projects/${sourceProjectId}`;
            const commit = revision("feature");
            if (url.pathname === `${sourcePath}/repository/commits/${commit}`) {
              const [parent, author_email, committer_email] = git("--git-dir", sourceBare, "show", "-s", "--format=%P%n%ae%n%ce", commit).split("\n");
              return json(reply, { id: commit, parent_ids: [parent], author_email, committer_email });
            }
            supplied[`${sourcePath}/repository/branches/feature`] = { name: "feature", commit: { id: revision("feature") },
              can_push: request.headers.authorization === "Bearer synthetic-oauth" };
            supplied[`${path}/repository/branches/main`] = { name: "main", commit: { id: targetRevision("main") }, can_push: false };
            if (forkRebase) {
              supplied[`${path}/repository/branches/feature`] = { name: "feature", commit: { id: targetRevision("feature") }, can_push: false };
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
        issueEvents.push("draft");
        if (interrupt) {
          await interrupt("draft");
          return reply.destroy();
        }
        return json(reply, draft, 201);
      }
      const upload = "git-upload-pack", receive = "git-receive-pack";
      const service = url.searchParams.get("service");
      const gitRoute = url.pathname.startsWith(sourceRoute + "/") ? sourceRoute : route;
      if (request.method === "GET" && url.pathname === `${gitRoute}/info/refs` && (service === upload || service === receive) ||
          request.method === "POST" && (url.pathname === `${gitRoute}/${upload}` || url.pathname === `${gitRoute}/${receive}`)) {
        if (rebase && (service === receive || url.pathname.endsWith("/" + receive))) {
          if (gitRoute !== sourceRoute) return reply.writeHead(403).end();
          const authorization = "Basic " + Buffer.from("oauth2:synthetic-oauth").toString("base64");
          if (request.headers.authorization !== authorization) return reply.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' }).end();
          if (request.method === "GET" && concurrentHead && !sourceMoved) {
            git("--git-dir", sourceBare, "update-ref", "refs/heads/feature", concurrentHead, head);
            sourceMoved = true;
          }
          if (request.method === "POST") {
            await beforeReceive?.();
            authorizedPushes += 1;
          }
        }
        if (!includeMergeRequest && service === receive) issueEvents.push("push-attempt");
        if (!includeMergeRequest && url.pathname.endsWith("/" + receive) && interrupt) {
          return gitHttp(request, reply, root, url, async () => {
            issueEvents.push("push");
            await interrupt!("push");
          });
        }
        return gitHttp(request, reply, root, url);
      }
      reply.writeHead(404).end();
    } catch {
      reply.writeHead(500).end();
    }
  };
  const tls = secure || rebaseMode === "commits" ? await commitsTls(root) : undefined;
  const server = tls ? createSecureServer(tls.options, handle) : createServer(handle);
  server.listen(0, bindHost);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  origin = `${tls ? "https" : "http"}://${bindHost}:${address.port}`;
  return { origin, base, head, targetHead, sourceProjectId, sourceProjectPath, concurrentHead,
    get sourceMoved() { return sourceMoved; },
    revision, targetRevision, sourceParent: () => git("--git-dir", sourceBare, "rev-parse", "refs/heads/feature^"),
    sourceTree: () => git("--git-dir", sourceBare, "rev-parse", "refs/heads/feature^{tree}"),
    sourceCount: () => Number(git("--git-dir", sourceBare, "rev-list", "--count", base + "..refs/heads/feature")),
    beforePush(check: () => Promise<void>) { beforeReceive = check; },
    interruptIssueWrites(callback: NonNullable<typeof interrupt>) { interrupt = callback; },
    assertRecoveredIssue(taskId: string, planHash: string, approvalNoteId: string) {
      const branch = `ci-agent/issue-${issueIid}-task-${taskId.slice(0, 8)}`;
      const commit = revision(branch);
      assert.equal(revision(branch + "^"), base);
      assert.equal(git("--git-dir", bare, "reflog", "show", "--format=%H", "refs/heads/" + branch), commit);
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0]?.sha, commit);
      const description = String(drafts[0]?.description).split("\n");
      assert(description.includes(`Approved plan: \`${planHash}\``));
      assert(description.includes(`Approval note: ${approvalNoteId}`));
      assert(description.includes(`Implementation task: \`${taskId}\``));
      for (const write of ["push-attempt", "push", "draft"]) assert.equal(issueEvents.filter(event => event === write).length, 1);
      assert(issueEvents.slice(issueEvents.indexOf("push") + 1, issueEvents.indexOf("draft")).includes("read-head"));
      assert(issueEvents.slice(issueEvents.indexOf("draft") + 1).includes("read-draft"));
      console.log(`Recovered Issue task=${taskId} plan=${planHash} approval=${approvalNoteId} base=${base} tree=${revision(branch + "^{tree}")} head=${commit} refUpdates=1 drafts=1`);
    },
    issueEvents,
    get authorizedPushes() { return authorizedPushes; },
    drafts, notes, show: (branch: string, file: string) => git("--git-dir", branch === "feature" ? sourceBare : bare, "show", `${branch}:${file}`),
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      .finally(() => tls?.restore()) };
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

export function gitHttp(request: IncomingMessage, reply: ServerResponse, root: string, url: URL, loseReply?: () => Promise<void>) {
  const child = spawn("git", ["http-backend"], { env: { ...process.env, REQUEST_METHOD: request.method,
    GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
    CONTENT_TYPE: request.headers["content-type"], CONTENT_LENGTH: request.headers["content-length"],
    HTTP_GIT_PROTOCOL: request.headers["git-protocol"] as string | undefined }, stdio: ["pipe", "pipe", "ignore"] });
  child.on("error", () => reply.destroy());
  child.stdin.on("error", () => reply.destroy());
  request.pipe(child.stdin);
  let header = Buffer.alloc(0);
  child.stdout.on("data", chunk => {
    if (loseReply) return;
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
    if (code === 0 && loseReply) return void loseReply().finally(() => reply.destroy());
    if (code !== 0 && !reply.headersSent) reply.writeHead(500);
    reply.end();
  });
}
