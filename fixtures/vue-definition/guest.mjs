import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as https } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";
import { combinedDigest, inspectVueWorkspace, prewarmReviewRoot } from "../../docker/substrate-vue-hover/prepare.ts";
import { extractVueSnapshots, vueHoverSnapshots } from "../../docker/substrate-vue-hover/snapshots.ts";

const exec = promisify(execFile);
const pnpm = "/opt/ci-agent-hover/node_modules/.bin/pnpm";
const registry = "https://127.0.0.1:9443/";
const caFile = "/tmp/vue-fixture.pem";
let archives = 0;

// Only package tarballs recorded by CI. Warm Actors have no package server.
async function servePackages() {
  const key = "/tmp/vue-fixture.key";
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=fixture", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", caFile], { stdio: "ignore" });
  const server = https({ cert: readFileSync(caFile), key: readFileSync(key) }, (req, res) => {
    const path = decodeURIComponent(new URL(req.url, registry).pathname);
    const file = "/fixture/packages/" + createHash("sha256").update(path).digest("hex");
    if (!existsSync(file)) return res.writeHead(404).end();
    archives++;
    res.end(readFileSync(file));
  });
  await once(server.listen(9443, "127.0.0.1"), "listening");
  return server;
}

async function dockerInstall() {
  const server = await servePackages();
  try {
    // Same install flags as NodeModulesCache, using the pinned pnpm already in the image.
    const lock = readFileSync("pnpm-lock.yaml");
    const command = process.argv[3].replaceAll("corepack pnpm", pnpm);
    await exec("sh", ["-c", command], { env: { ...process.env, npm_config_registry: registry, NODE_EXTRA_CA_CERTS: caFile } });
    assert.deepEqual(readFileSync("pnpm-lock.yaml"), lock);
    assert.ok(archives > 0);
    console.log(JSON.stringify({ archives }));
  } finally { server.close(); server.closeAllConnections(); }
}

async function extract(input) {
  const cache = "/cache";
  const hot = !!input.preparedCache;
  assert.equal(existsSync(cache + "/store"), hot);
  const workspace = mkdtempSync("/tmp/definition-");
  const server = hot ? undefined : await servePackages();
  const events = [];
  const deadline = performance.now() + input.budgetMs;
  const snapshots = vueHoverSnapshots(input, workspace);
  try {
    const commits = [];
    const dependencies = [snapshots.head, snapshots.base].map((side, i) => {
      mkdirSync(side.dir);
      const archive = "/fixture/" + (i === 0 ? input.headSha : input.baseSha) + ".tar";
      // Return the revision Git put in each archive, independently of the host request.
      commits.push(execFileSync("git", ["get-tar-commit-id"], {
        input: readFileSync(archive).subarray(0, 1024), encoding: "utf8",
      }).trim());
      execFileSync("tar", ["-xf", archive, "-C", side.dir]);
      assert.ok(!existsSync(join(side.dir, "node_modules")));
      return { root: side.dir, cache, registry, deadline, scratchRoot: workspace, files: side.files.map(file => file.path),
        cacheMode: hot ? "offline" : "prepare", ...(!hot && { caFile }) };
    });
    const install = async (cwd, args, env, timeout) => {
      const start = performance.now();
      assert.equal(args.includes("--offline"), hot);
      await exec(pnpm, args, { cwd, env, timeout });
      events.push({ phase: "install", side: cwd === snapshots.head.dir ? "head" : "base",
        offline: hot, ms: Math.ceil(performance.now() - start) });
    };
    // Browser stores describe the head root. This fixture only changes Card.vue,
    // so both checkouts must have the exact same dependency descriptor.
    const [head, base] = await Promise.all(dependencies.map(inspectVueWorkspace));
    assert.equal(head.dependencyDigest, base.dependencyDigest);
    const digest = combinedDigest([head.dependencyDigest]);
    const prewarm = hot ? undefined : await prewarmReviewRoot(workspace, { cache, registry, deadline, caFile }, install);
    if (hot) assert.equal(input.preparedCache.dependencyDigest, digest);
    else {
      assert.equal(prewarm.status, "prewarmed", prewarm.vueFailure);
      assert.equal(prewarm.dependencyDigest, digest);
    }
    const output = await extractVueSnapshots(snapshots, {
      // On a producer prewarmReviewRoot has already installed the head.
      dependencies: hot ? dependencies : dependencies.slice(1),
      restoredDigest: hot ? combinedDigest([head.dependencyDigest, head.dependencyDigest]) : undefined,
      signal: AbortSignal.timeout(input.budgetMs),
      async extract(request) {
        const start = performance.now();
        const budgetMs = Math.floor(deadline - start);
        const file = join(workspace, "request.json");
        writeFileSync(file, JSON.stringify({ ...request, references: request.base ? undefined : input.references,
          fallbackTypescript: "/opt/ci-agent-hover", budgetMs, maxTokensPerFile: input.maxTokensPerFile,
          fullMaxLines: input.fullFileMaxLines }));
        const { stdout } = await exec("node", ["--max-old-space-size=3072", "/usr/local/lib/ci-agent/ci-agent-hover-ts.mjs", file],
          { cwd: workspace, timeout: budgetMs, maxBuffer: 8 * 1024 ** 2, env: { HOME: workspace, PATH: process.env.PATH } });
        events.push({ phase: "extract", side: request.base ? "base" : "head", ms: Math.ceil(performance.now() - start) });
        return JSON.parse(stdout);
      },
    }, install);
    assert.equal(output.status, "ready", output.vueFailure);
    assert.ok(output.result.base);
    assert.equal(archives > 0, !hot);
    return { digest, prewarm, archives, events, output: { ...output, headSha: commits[0], baseSha: commits[1] } };
  } finally {
    server?.close();
    server?.closeAllConnections();
    rmSync(workspace, { recursive: true, force: true });
    assert.ok(!existsSync(workspace));
  }
}

if (process.argv[2] === "install") await dockerInstall();
else {
  const uid = readFileSync("/run/identity/uid", "utf8").trim();
  let state = "ready", receipt, failure;
  createServer(async (req, res) => {
    if (req.method === "POST" && state === "ready") {
      state = "running";
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      void extract(JSON.parse(Buffer.concat(chunks))).then(value => { receipt = value; state = "done"; },
        error => { failure = error.message.slice(0, 400); state = "failed"; });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ uid, state, receipt, failure }));
  }).listen(80, "0.0.0.0");
}
