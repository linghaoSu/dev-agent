import { execFile, type spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Transform } from "node:stream";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { buildViewHoverActorTemplate } from "../apps/server/src/runtime/substrate/view-diff-template.ts";
import { materializeHoverSnapshots } from "../docker/substrate-review/hover-snapshots.ts";

const exec = promisify(execFile);

const archiveFixture = vi.hoisted(() => ({
  spawn: undefined as undefined | ((actual: typeof spawn, ...args: Parameters<typeof spawn>) => ReturnType<typeof spawn>),
}));

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => archiveFixture.spawn
    ? archiveFixture.spawn(actual.spawn, ...args) : actual.spawn(...args);
  return { ...actual, spawn };
});

function gateArchiveEof(baseline = false): () => boolean {
  const gatedArchive = new PassThrough();
  let gitEnded = false;
  let tarReadPastArchive = false;
  const releaseEof = () => {
    if (gitEnded && tarReadPastArchive) gatedArchive.end();
  };
  archiveFixture.spawn = (spawn, command, args = [], options) => {
    if (command === "tar") {
      const extractFlags = baseline ? args.filter(arg => arg !== "--ignore-zeros") : args;
      const child = spawn(command, [...extractFlags, "--checkpoint=1", "--checkpoint-action=echo=hover-read:%u"],
        { ...options, stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", chunk => {
        stderr += String(chunk);
        // This Git archive is one record. GNU tar announces its next read before blocking for EOF.
        if (stderr.includes("hover-read:2\n")) {
          tarReadPastArchive = true;
          releaseEof();
        }
      });
      return child;
    }
    const child = spawn(command, args, options);
    if (command === "git" && args.includes("archive")) {
      const stdout = child.stdout!;
      stdout.once("end", () => { gitEnded = true; releaseEof(); });
      stdout.pipe(gatedArchive, { end: false });
      child.stdout = gatedArchive;
    }
    return child;
  };
  return () => tarReadPastArchive;
}

it("fetches a pinned Vue snapshot over TLS using the Actor's mounted CA and the real Git child", async () => {
  const root = await mkdtemp(join(tmpdir(), "vue-trust-"));
  const key = join(root, "tls.key");
  const cert = join(root, "roots.pem");
  const sources = join(root, "sources");
  try {
    await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
    await mkdir(sources);
    const git = async (...args: string[]) => (await exec("git", ["-c", "user.name=CI", "-c", "user.email=dev@example.test", ...args],
      { cwd: sources })).stdout.trim();
    await git("init", "--initial-branch=main", "--template=", "--object-format=sha1");
    await writeFile(join(sources, "Title.vue"), "<template />");
    await git("add", "Title.vue");
    await git("commit", "-m", "add Vue component");
    await git("update-server-info");
    const headSha = await git("rev-parse", "HEAD");
    const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
      const path = new URL(req.url!, "https://127.0.0.1").pathname;
      if (req.method !== "GET" || req.headers.authorization !== "Bearer substrate-egress-placeholder" ||
          !/^\/demo\.git\/(HEAD|info\/refs|objects\/[0-9a-f]{2}\/[0-9a-f]{38})$/.test(path)) {
        res.writeHead(404).end();
        return;
      }
      const bytes = await readFile(join(sources, ".git", path.slice("/demo.git/".length))).catch(() => undefined);
      res.writeHead(bytes ? 200 : 404, { "content-type": "text/plain" }).end(bytes);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const repositoryOrigin = "https://127.0.0.1:" + address.port;
      const options = { atespace: "ci", workerSelector: { pool: "dedicated" }, repositoryOrigin,
        resources: { cpuMillicores: 1000, memoryBytes: 1024 ** 3 }, image: "registry.example.test/vue@sha256:" + "a".repeat(64),
        viewHoverOrigin: "https://views.example.test", gitlabReadCredentialUri: "ate-secret://ci/connector/gitlab-read",
        vueRegistry: "https://packages.example.test" };
      for (const durableVueCache of [false, true]) {
        const { template, rules } = buildViewHoverActorTemplate({ ...options, durableVueCache });
        const env = template.containers[0]!.env!;
        expect(env).toContainEqual({ name: "SSL_CERT_FILE", value: "/run/ci-agent-trust/roots.pem" });
        expect(rules.at(-1)).toEqual({ https: { hostnames: ["packages.example.test"], ports: { numbers: [443] } } });
        for (const entry of env) vi.stubEnv(entry.name, entry.value.replace("/run/ci-agent-trust/", root + "/"));
        const dir = join(root, String(durableVueCache));
        await mkdir(dir);
        await materializeHoverSnapshots({ repositoryUrl: repositoryOrigin + "/demo.git", headSha },
          repositoryOrigin, dir, AbortSignal.timeout(10_000));
        expect(await readFile(join(dir, "head", "Title.vue"), "utf8")).toBe("<template />");
      }

      const tarReadPastArchive = gateArchiveEof();
      const eofDir = join(root, "delayed-eof");
      await mkdir(eofDir);
      const input = { repositoryUrl: repositoryOrigin + "/demo.git", headSha };
      await materializeHoverSnapshots(input, repositoryOrigin, eofDir, AbortSignal.timeout(10_000));
      expect(tarReadPastArchive()).toBe(true);
      expect(await readFile(join(eofDir, "head", "Title.vue"), "utf8")).toBe("<template />");

      const baselineReadPastArchive = gateArchiveEof(true);
      const baselineDir = join(root, "baseline-eof");
      await mkdir(baselineDir);
      await expect(materializeHoverSnapshots(input, repositoryOrigin, baselineDir, AbortSignal.timeout(10_000)))
        .rejects.toHaveProperty("code", "ERR_STREAM_PREMATURE_CLOSE");
      expect(baselineReadPastArchive()).toBe(false);

      archiveFixture.spawn = (spawn, command, args = [], options) => {
        const child = spawn(command, args, options);
        if (command === "git" && args.includes("archive")) {
          const stdout = child.stdout!;
          const corrupt = new Transform({ transform(chunk: Buffer, _encoding, callback) {
            callback(null, Buffer.alloc(chunk.length, 0x61));
          } });
          child.stdout = stdout.pipe(corrupt);
        }
        return child;
      };
      const corruptDir = join(root, "corrupt-archive");
      await mkdir(corruptDir);
      await expect(materializeHoverSnapshots(input, repositoryOrigin, corruptDir, AbortSignal.timeout(10_000)))
        .rejects.toThrow("Could not materialize pinned hover snapshot");
    } finally {
      archiveFixture.spawn = undefined;
      server.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
