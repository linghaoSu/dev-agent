// Real hover extraction, indexing and HTTP definition route. The only repository
// is the fixed Git history prepared on the hosted runner. No GitLab login needed.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import Fastify from "fastify";
import { defaultReviewViewHoverConfig } from "../../apps/server/src/config.ts";
import { setOauthUser } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { parseUnifiedDiff } from "../../apps/server/src/modules/review-view/diff.ts";
import { computeReviewViewHover } from "../../apps/server/src/modules/review-view/hover.ts";
import { listCacheUnits, evictHoverCache } from "../../apps/server/src/modules/review-view/hover-cache.ts";
import { registerReviewViewCommentRoutes } from "../../apps/server/src/modules/review-view/http/comments.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { nativeRunner } from "./native.mts";

const [backend, image] = process.argv.slice(2);
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.ok(backend === "docker" || backend === "substrate");
const root = process.env.RUNNER_TEMP + "/vue-definition";
const workspacePath = join(root, "seed");
const out = process.env.RUNNER_TEMP + "/tool-receipt";
const git = (...args: string[]) => execFileSync("git", args, { cwd: workspacePath, encoding: "utf8" });
const headSha = git("rev-parse", "HEAD").trim();
const baseSha = git("rev-parse", "HEAD^").trim();
const refs = { headSha, baseSha, startSha: baseSha };
const lock = createHash("sha256").update(git("show", headSha + ":pnpm-lock.yaml")).digest("hex");
const diff = parseUnifiedDiff(git("diff", baseSha, headSha), refs);
assert.equal(diff.files.length, 1);
const { fileId, newPath } = diff.files[0];
assert.equal(newPath, "src/Card.vue");
const sourceLine = git("show", headSha + ":" + newPath).split("\n")[3];
assert.equal(sourceLine, "  return label().trim();");
const path = "packages/api/index.ts";
const original = git("show", headSha + ":" + path).trimEnd();
const exec = promisify(execFile);
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const native = backend === "substrate" ? await nativeRunner(image) : undefined;
const imageId = docker("image", "inspect", "--format", "{{.Id}}", "vue-definition:current");
const config = { ...defaultReviewViewHoverConfig(root), timeoutMs: 300_000, installTimeoutMs: 300_000,
  ...(!native && { backfillTimeoutMs: 300_000 }) };
const cacheRoot = join(config.root, "cache");

async function dockerRun(task, record, signal) {
  assert.ok(!native, "a native run must not start a Docker fallback");
  const install = task.name.startsWith("ci-agent-hover-install-");
  const command = install ? ["node", "/fixture/guest.mjs", "install", task.command[2]] : task.command;
  const start = performance.now();
  try {
    const { stdout, stderr } = await exec("docker", ["run", "--rm", "--name", task.name, "--network", "none", "--memory", "768m",
      "--cpus", "1", "--user", process.getuid() + ":" + process.getgid(), "--env", "HOME=/tmp",
      ...Object.entries(task.env ?? {}).flatMap(([key, value]) => ["-e", key + "=" + value]),
      ...task.mounts.flatMap(mount => ["-v", mount.source + ":" + mount.destination + (mount.readOnly ? ":ro" : "")]),
      ...(task.workdir ? ["-w", task.workdir] : []), "--entrypoint", command[0], image, ...command.slice(1)],
    { signal, timeout: task.timeoutMs, maxBuffer: 10 * 1024 * 1024 });
    if (install) record.archives = JSON.parse(stdout).archives;
    else task.onStdout?.(stdout);
    record.events.push({ phase: install ? "install" : "extract", ms: Math.ceil(performance.now() - start) });
    return { exitCode: 0, timedOut: false, stdout, stderr };
  } finally {
    const left = () => docker("ps", "-aq", "--filter", "name=^/" + task.name + "$");
    if (left()) docker("rm", "-f", task.name);
    assert.equal(left(), "");
    record.removedContainers.push(task.name);
  }
}

async function measure(record, source) {
  const store = new InMemoryStore();
  const app = Fastify();
  const scope = { projectId: 7, mergeRequestIid: 1, generation: 1 };
  app.addHook("preHandler", async request => setOauthUser(request, {
    id: 7, username: "fixture", scopes: ["read_api"], accessToken: "synthetic", accessTokenExpiresAt: "2099-01-01T00:00:00Z",
  }));
  registerReviewViewCommentRoutes(app, {
    store, hasProjectAccess: async () => true, botUsername: "Fixture", ...(native && { nativeSymbolProjects: new Set([7]) }),
    gitlabForUser: () => ({
      async downloadProjectFileRaw(project, file, ref) {
        assert.deepEqual([project, file, ref], [7, path, headSha]);
        const body = git("show", ref + ":" + file);
        return { body: new Response(body).body, contentType: "text/plain", contentLength: String(Buffer.byteLength(body)) };
      },
    }),
  });
  await store.upsertMergeRequestLifecycle({ ...scope, containerId: record.id, workspacePath, headSha, lastReviewedSha: headSha, status: "OPEN" });
  const { view } = await store.createReviewView({ ...scope, ...refs, reviewTaskId: record.id, status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY", diff });
  await app.ready();
  const start = performance.now();
  try {
    const signal = AbortSignal.timeout(300_000);
    const index = await computeReviewViewHover({ viewId: view.id, projectId: 7, diff, ...(!native && { workspacePath }) }, {
      config, image, store, signal, log: message => console.log(record.id, message),
      run: task => dockerRun(task, record, signal),
      ...(native && { scopedExtract: (targets, remaining) => {
        assert.ok(config.backfillTimeoutMs > 300_000 && remaining > 0 && remaining <= 300_000);
        record.extractionBudgetMs = remaining;
        return native.extract(record, config, targets, remaining, source, signal);
      } }),
    });
    assert.equal(index?.status, "ready", index?.unavailableReason);
    record.compiler = index.source;
    assert.equal(index.source.vue?.version, "2.1.10（TypeScript 5.9.3）");
    const token = index.files[fileId].tokens.findIndex(entry => entry.line === 4 && entry.col === 10 && entry.len === 5);
    assert.ok(token >= 0, "the changed Vue line has no label token");
    const query = new URLSearchParams({ fileId, side: "new", token: String(token) });
    const response = await app.inject({ method: "GET", url: "/api/review-views/" + view.id + "/definition?" + query });
    assert.equal(response.statusCode, 200, response.body);
    const def = response.json();
    assert.deepEqual([def.origin, def.side, def.sha, def.path, def.nameLine], ["repo", "new", headSha, path, 1]);
    assert.equal(def.lines.join("\n").trimEnd(), original);
    record.definition = { sha: def.sha, path, nameLine: def.nameLine, text: original };
    record.elapsedMs = Math.ceil(performance.now() - start);
    assert.ok(record.elapsedMs <= 300_000);
    record.installs = record.events.filter(e => e.phase === "install").length;
    record.extractions = record.events.filter(e => e.phase === "extract").length;
    assert.equal(record.installs, native ? 2 : record.warm ? 0 : 1);
    assert.equal(record.extractions, native ? 2 : 1);
    assert.equal(record.archives > 0, !record.warm);
    if (!native) {
      assert.deepEqual(readdirSync(join(config.root, "work")), []);
      record.workspaceRemoved = true;
      const units = await listCacheUnits(cacheRoot);
      assert.equal(units.length, 1);
      assert.equal(units[0].busy, false);
      record.cacheEntry = units[0].dir.split("/").at(-1);
    }
  } finally {
    record.elapsedMs ??= Math.ceil(performance.now() - start);
    await app.close();
  }
}

const rows = [];
const file = join(out, backend + ".json");
try {
  for (const round of [1, 2, 3]) {
    const tag = "vue-pair-" + round;
    let source;
    try {
      if (!native) assert.deepEqual(await listCacheUnits(cacheRoot), []);
      for (const warm of [false, true]) {
        const id = tag + (warm ? "-warm" : "-cold");
        const row = { backend, round, warm, id, imageId, image, revision: process.env.GITHUB_SHA, baseSha, headSha, lock,
          input: { path: newPath, line: 4, col: 10 }, archives: 0, events: [], ...(!native && { removedContainers: [] }) };
        rows.push(row);
        try {
          await measure(row, source);
          if (native && !warm) source = await native.publish(row, tag);
          if (!native && warm) assert.equal(row.cacheEntry, rows.at(-2).cacheEntry);
          row.passed = true;
        } finally {
          if (native) {
            await native.remove("Actor", id);
            row.actorRemoved = true;
          }
          console.log(row);
        }
      }
    } finally {
      if (native) await native.remove("Tag", tag);
      else {
        await evictHoverCache({ cacheRoot, maxBytes: 0, all: true });
        assert.deepEqual(await listCacheUnits(cacheRoot), []);
      }
      for (const row of rows.filter(row => row.round === round)) row.cacheRemoved = true;
      writeFileSync(file, JSON.stringify(rows, null, 2));
    }
  }
  if (native) {
    const dockerRows = JSON.parse(readFileSync(join(out, "docker.json"), "utf8"));
    const facts = values => values.map(({ round, warm, revision, imageId, baseSha, headSha, lock, input, compiler, definition }) =>
      ({ round, warm, revision, imageId, baseSha, headSha, lock, input, compiler, definition }));
    assert.equal(dockerRows.length, 6);
    assert.deepEqual(facts(rows), facts(dockerRows));
    assert.equal(new Set(rows.map(row => row.actorUid)).size, 6);
    console.log("12 cross-file definitions verified through the review view API within 300 seconds each");
  }
} finally { await native?.close(); }
