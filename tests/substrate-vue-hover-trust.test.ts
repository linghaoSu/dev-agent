import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { buildViewHoverActorTemplate } from "../apps/server/src/runtime/substrate/view-diff-template.ts";
import { materializeHoverSnapshots } from "../docker/substrate-review/hover-snapshots.ts";

const exec = promisify(execFile);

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
      const baselineFailures: unknown[] = [];
      for (const [durableVueCache, diagnostic] of [[false, "observe"], [true, "observe"], [false, "hold"], [false, "drain"]] as const) {
        const { template, rules } = buildViewHoverActorTemplate({ ...options, durableVueCache });
        const env = template.containers[0]!.env!;
        expect(env).toContainEqual({ name: "SSL_CERT_FILE", value: "/run/ci-agent-trust/roots.pem" });
        expect(rules.at(-1)).toEqual({ https: { hostnames: ["packages.example.test"], ports: { numbers: [443] } } });
        for (const entry of env) vi.stubEnv(entry.name, entry.value.replace("/run/ci-agent-trust/", root + "/"));
        vi.stubEnv("CI_AGENT_TEST_HOVER_ARCHIVE_PIPE", diagnostic);
        const dir = join(root, `${durableVueCache}-${diagnostic}`);
        await mkdir(dir);
        const materialized = materializeHoverSnapshots({ repositoryUrl: repositoryOrigin + "/demo.git", headSha },
          repositoryOrigin, dir, AbortSignal.timeout(10_000));
        try {
          if (diagnostic === "hold") await expect(materialized).rejects.toHaveProperty("code", "ERR_STREAM_PREMATURE_CLOSE");
          else await materialized;
          expect(await readFile(join(dir, "head", "Title.vue"), "utf8")).toBe("<template />");
        } catch (error) {
          // Run both diagnostic controls even if an untouched HTTPS path reproduces the race.
          if (diagnostic !== "observe") throw error;
          baselineFailures.push(error);
        }
      }
      if (baselineFailures.length) throw baselineFailures[0];
    } finally {
      server.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
