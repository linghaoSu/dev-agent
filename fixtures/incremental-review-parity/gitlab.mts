import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Task } from "@ci-agent/shared";
import { GitLabClient, type GitLabDiscussionNotePosition, type GitLabMergeRequestDiscussion } from "../../packages/gitlab/src/client.ts";
import { gitHttp } from "../docker-issue-plan/gitlab.mts";
import { seedIncrementalReviewHistory } from "./scenario.mts";

const exec = promisify(execFile);
type History = Awaited<ReturnType<typeof seedIncrementalReviewHistory>>;
const slug = "synthetic/incremental";
const repoRoute = `/${slug}.git`;
const driver = { id: 11, username: "fixture-driver" };
const reviewer = { id: 22, username: "fixture-bot" };
const pushHeader = "X-Incremental-Fixture-Driver";
const driverProof = "synthetic-driver";
const botToken = "synthetic-review-bot";
const consoleToken = "synthetic-review-console-access";
export const reviewConsoleCode = "synthetic-review-console-code";

function send(reply: ServerResponse, status: number, payload?: unknown) {
  reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

async function readNote(request: IncomingMessage) {
  let body = "";
  for await (const chunk of request) {
    body += String(chunk);
    assert(Buffer.byteLength(body) <= 128 * 1024);
  }
  const result = JSON.parse(body) as { body?: unknown; position?: GitLabDiscussionNotePosition };
  assert(typeof result.body === "string");
  return { body: result.body, position: result.position };
}

export async function startIncrementalGitLab(input: {
  root: string;
  source: string;
  history: History;
  projectId: number;
  iid: number;
  host?: string;
  captureFindings?: boolean;
}) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const host = input.host ?? "127.0.0.1";
  assert(/^(?:127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/.test(host));
  const { root, source, history, iid, projectId } = input;
  const gitConfig = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const bare = join(root, repoRoute.slice(1));
  await mkdir(join(root, "synthetic"), { recursive: true });
  const git = async (args: string[], cwd = bare) =>
    (await exec("git", ["-C", cwd, ...args], { env: gitConfig, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout;
  await git(["init", "--bare", "--initial-branch=main", bare], root);
  await git(["config", "http.receivepack", "true"]);
  await git(["push", bare, `${history.base}:refs/heads/main`, `${history.h1}:refs/heads/${history.branch}`], source);
  const ref = async (branch: string) => (await git(["rev-parse", "--verify", `refs/heads/${branch}`])).trim();
  const current = () => ref(history.branch);
  const api = `/api/v4/projects/${projectId}`;
  const discussions: GitLabMergeRequestDiscussion[] = [];
  const mrPath = `${api}/merge_requests/${iid}`;
  const mrId = 1000 + iid;
  const project = { id: projectId, path_with_namespace: slug, default_branch: "main" };
  const sourceNote = { id: 71, body: "/review",
    author: driver, system: false, internal: false, confidential: false,
    created_at: new Date().toISOString() };
  let nextReviewNoteId = sourceNote.id + 1;
  const notes = new Map([[sourceNote.id, sourceNote]]);
  notes.set(70, { ...sourceNote, id: 70, body: "/fix Users validate custom configuration" });
  const updates = new Map<number, Set<string>>();
  const completedNotes: string[] = [];
  const recordCompletedNote = (body: string) => {
    if (body.includes("- 状态: `COMPLETED`")) completedNotes.push(body);
  };
  let origin = "";
  let state = "opened";
  const refs = async (head: string) => {
    const target = await ref("main");
    assert.equal(target, history.base);
    const base = (await git(["merge-base", target, head])).trim();
    assert.equal(base, history.base);
    return { head_sha: head, base_sha: base, start_sha: target };
  };
  const mr = async () => {
    const head = await current();
    return { id: mrId, iid, project_id: projectId, source_project_id: projectId, target_project_id: projectId,
      title: "Synthetic incremental review", state, source_branch: history.branch, target_branch: "main",
      web_url: `${origin}/${slug}/-/merge_requests/${iid}`, sha: head, last_commit: { id: head }, diff_refs: await refs(head), reviewers: [reviewer] };
  };
  const version = async (head: string, id: number) => {
    const currentRefs = await refs(head);
    return { id, merge_request_id: mrId, state: "collected", head_commit_sha: head,
      base_commit_sha: currentRefs.base_sha, start_commit_sha: currentRefs.start_sha, created_at: new Date(id * 1000).toISOString() };
  };
  const diffs = async (head: string) => {
    const { base_sha } = await refs(head);
    const patch = await git(["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/",
      base_sha, head, "--", history.implementation]);
    const hunk = patch.indexOf("\n@@ ");
    assert(hunk >= 0);
    return [{ old_path: history.implementation, new_path: history.implementation, diff: patch.slice(hunk + 1),
      new_file: false, renamed_file: false, deleted_file: false, collapsed: false, too_large: false }];
  };
  const server = createServer(async (request, reply) => {
    try {
      const url = new URL(request.url!, origin);
      const route = url.pathname;
      if (route === repoRoute + "/info/refs" && request.method === "GET" ||
          (route === repoRoute + "/git-upload-pack" || route === repoRoute + "/git-receive-pack") && request.method === "POST") {
        const push = route.endsWith("git-receive-pack") || url.searchParams.get("service") === "git-receive-pack";
        if (push && request.headers[pushHeader.toLowerCase()] !== driverProof) return send(reply, 403);
        return gitHttp(request, reply, root, url);
      }
      const noteMatch = route.startsWith(mrPath + "/notes/") && /^\d+$/.test(route.slice((mrPath + "/notes/").length))
        ? Number(route.slice((mrPath + "/notes/").length)) : undefined;
      if (request.method === "POST" && route === "/oauth/token") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const form = new URLSearchParams(body);
        if (form.get("code") !== reviewConsoleCode) return send(reply, 400);
        return send(reply, 200, { access_token: consoleToken, refresh_token: "synthetic-review-console-refresh",
          token_type: "Bearer", scope: "api write_repository", expires_in: 3600, created_at: Math.floor(Date.now() / 1000) });
      }
      if (request.method === "GET") {
        if (route === "/api/v4/user") return send(reply, 200,
          request.headers.authorization === `Bearer ${consoleToken}` ? driver : reviewer);
        if (route === `/api/v4/users/${driver.id}`) return send(reply, 200, { ...driver, state: "active" });
        if (route === `${api}/members/all/${driver.id}`) return send(reply, 200, { ...driver, access_level: 40 });
        if (route === api) return send(reply, 200, { ...project, web_url: origin + "/" + slug, http_url_to_repo: origin + repoRoute });
        if (route === mrPath) return send(reply, 200, await mr());
        if (route === mrPath + "/reviewers") return send(reply, 200, [reviewer]);
        if (route === mrPath + "/diffs") return send(reply, 200, await diffs(await current()));
        if (route === mrPath + "/changes") return send(reply, 200, { ...await mr(), changes: await diffs(await current()) });
        if (route === mrPath + "/versions") {
          const head = await current();
          return send(reply, 200, head === history.h2 ? [await version(head, 2), await version(history.h1, 1)] : [await version(head, 1)]);
        }
        if (route === mrPath + "/versions/1" || route === mrPath + "/versions/2" && await current() === history.h2) {
          const id = route.endsWith("/1") ? 1 : 2;
          const head = id === 1 ? history.h1 : history.h2;
          return send(reply, 200, { ...await version(head, id), diffs: await diffs(head) });
        }
        if (route === mrPath + "/notes") return send(reply, 200, [...notes.values()]);
        if (noteMatch !== undefined) return send(reply, notes.has(noteMatch) ? 200 : 404, notes.get(noteMatch));
        if (route === mrPath + "/discussions") return send(reply, 200, discussions);
        if (route === mrPath + "/commits") {
          const head = await current();
          return send(reply, 200, (await git(["rev-list", "--reverse", `${history.base}..${head}`])).trim().split("\n").map(id => ({ id })));
        }
        for (const branch of ["main", history.branch]) {
          if (route === `${api}/repository/branches/${branch}`) return send(reply, 200, { name: branch, commit: { id: await ref(branch) } });
        }
      }
      if (request.method === "POST" && route === mrPath + "/notes") {
        const { body } = await readNote(request);
        const note = { id: 1000 + notes.size, body, author: reviewer, system: false, internal: false, confidential: false,
          created_at: new Date().toISOString() };
        notes.set(note.id, note);
        recordCompletedNote(note.body);
        return send(reply, 201, note);
      }
      if (input.captureFindings && request.method === "POST" && route === mrPath + "/discussions") {
        if (request.headers["private-token"] !== botToken) return send(reply, 401);
        const { body, position } = await readNote(request);
        const id = 2000 + discussions.length;
        const discussion = { id: `fixture-review-${id}`, individual_note: false,
          notes: [{ id, body, position, author: reviewer, resolvable: true }] } satisfies GitLabMergeRequestDiscussion;
        discussions.push(discussion);
        return send(reply, 201, discussion);
      }
      if (request.method === "PUT" && noteMatch !== undefined && noteMatch !== sourceNote.id) {
        const note = notes.get(noteMatch);
        if (!note) return send(reply, 404);
        note.body = (await readNote(request)).body;
        recordCompletedNote(note.body);
        const revisions = updates.get(noteMatch) ?? new Set<string>();
        revisions.add(await current());
        updates.set(noteMatch, revisions);
        return send(reply, 200, note);
      }
      return send(reply, 404);
    } catch {
      if (reply.headersSent) reply.destroy();
      else send(reply, 500);
    }
  });
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  origin = `http://${host}:${address.port}`;
  const client = new GitLabClient({ baseUrl: origin, token: botToken });
  const reviewNote = async (note: typeof sourceNote) => ({ object_kind: "note", event_type: "note", project, user: driver,
    merge_request: await mr(), object_attributes: { ...note, action: "create", note: note.body, noteable_type: "MergeRequest",
      noteable_id: mrId, noteable_iid: iid } });
  return {
    origin, client, project, driver, reviewer, botToken,
    firstReviewNote: await reviewNote(sourceNote),
    async newReviewNote() {
      const note = { ...sourceNote, id: nextReviewNoteId++, created_at: new Date().toISOString() };
      assert(!notes.has(note.id));
      notes.set(note.id, note);
      return reviewNote(note);
    },
    async sameHeadReviewerAssignment() {
      const details = await mr();
      return { object_kind: "merge_request", project, user: driver, reviewers: [reviewer],
        changes: { reviewers: { previous: [], current: [reviewer] } },
        object_attributes: { ...details, action: "update", last_commit: { id: details.sha } } };
    },
    async pushAndExposeHead(head: string) {
      assert.equal(head, history.h2);
      assert.equal(await current(), history.h1);
      await git(["-c", `http.extraHeader=${pushHeader}: ${driverProof}`, "push", origin + repoRoute,
        `${head}:refs/heads/${history.branch}`], source);
      const visible = await client.getMergeRequest(projectId, iid);
      assert.equal(visible.sha, head);
      assert.deepEqual(visible.diff_refs, { head_sha: head, base_sha: history.base, start_sha: history.base });
      assert.equal(await client.getBranchHeadSha(projectId, history.branch), head);
      assert.equal(await client.getBranchHeadSha(projectId, "main"), history.base);
      const [latest] = await client.listMergeRequestDiffVersions(projectId, iid);
      assert(latest?.head_commit_sha === head);
      const detail = await client.getMergeRequestDiffVersion(projectId, iid, latest.id);
      assert(detail.diffs?.some(diff => diff.new_path === history.implementation && diff.diff.includes("+  return input * 3;")));
    },
    async closeMergeRequest() {
      state = "closed";
      const details = await mr();
      return { object_kind: "merge_request", event_type: "merge_request", project, user: driver,
        object_attributes: { ...details, action: "close", last_commit: { id: details.sha } } };
    },
    countCompletedReports(taskId: string) {
      return completedNotes.filter(body => body.includes(`/?task=${encodeURIComponent(taskId)}`)).length;
    },
    async assertReportedTask(task: Task) {
      assert.equal(task.status, "COMPLETED");
      assert.equal(task.reportStatus, "REPORTED");
      assert(task.statusNoteId && task.headSha);
      const id = Number(task.statusNoteId);
      assert(updates.get(id)?.has(task.headSha));
      const note = await client.getMergeRequestNote(projectId, iid, task.statusNoteId);
      assert(note && Number(note.id) === id && note.author?.id === reviewer.id &&
        note.body?.includes("- 状态: `COMPLETED`") && note.body.includes(`- 提交 SHA: \`${task.headSha}\``) &&
        note.body.includes(`/?task=${encodeURIComponent(task.id)}`));
      return note.body;
    },
    async assertReportedFinding(task: Task, finding: { title: string; body: string; path: string; line: number }) {
      const published = await client.listMergeRequestDiscussions(projectId, iid);
      assert.equal(published.length, 1);
      const discussion = published[0]!;
      assert(discussion.notes?.length === 1);
      const note = discussion.notes[0]!;
      assert.equal(note.author?.id, reviewer.id);
      assert(note.body?.includes(finding.title) && note.body.includes(finding.body));
      assert.deepEqual(note.position, { position_type: "text", base_sha: history.base, start_sha: history.base,
        head_sha: task.headSha, old_path: finding.path, new_path: finding.path, new_line: finding.line });
      assert.equal(task.publishedReviewDiscussions?.[0]?.discussionId, discussion.id);
    },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
