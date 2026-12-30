// GitHub Actions only. All registry writes target the job's throwaway loopback registry.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { promisify } from "node:util";
import { createDockerProjectTools } from "../../packages/runner/src/docker-project-tools.ts";
import { ProjectToolNotStartedError } from "../../packages/runner/src/project-tools.ts";
import { verifyToolScenario } from "../project-tools/scenario.mts";
import { verifyToolWait } from "../project-tools/wait.mts";
import { verifyProjectRun } from "./cli.mts";

const [, , registry, host, cli] = process.argv;
assert.match(registry, /^127\.0\.0\.1:\d+$/);
const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: 90_000 });
const credential = await mkdtemp(process.env.RUNNER_TEMP + "/tool-credential-");
const auth = Buffer.from("fixture:" + randomBytes(24).toString("hex")).toString("base64");
let allowed = true;
// The test credential grants only GET and HEAD. Never forward it to the backing registry.
const gate = createServer((req, res) => {
  if (!["GET", "HEAD"].includes(req.method!) || !req.url?.startsWith("/v2/")) return res.writeHead(403).end();
  if (!allowed || req.headers.authorization !== "Basic " + auth) {
    return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"', "Docker-Distribution-Api-Version": "registry/2.0" }).end();
  }
  const upstream = request({ hostname: "127.0.0.1", port: registry.split(":")[1], path: req.url,
    method: req.method, headers: { accept: req.headers.accept ?? "*/*" } }, reply => {
    res.writeHead(reply.statusCode!, reply.headers);
    reply.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  upstream.end();
});
await once(gate.listen(0, "127.0.0.1"), "listening");
const address = gate.address();
assert.ok(address && typeof address !== "string");
const endpoint = "127.0.0.1:" + address.port;
const image = endpoint + "/fixture/go:current";
const helmImage = endpoint + "/fixture/helm:current";
const pullCredential = { id: "fixture", dockerConfigDir: credential };
const backend = createDockerProjectTools(host);
const signal = AbortSignal.timeout(840_000);
try {
  await writeFile(credential + "/config.json", JSON.stringify({ auths: { [endpoint]: { auth } },
    proxies: { default: { httpProxy: "http://proxy.invalid" } } }), { mode: 0o600 });
  process.env.DOCKER_CONFIG = credential;
  process.env.FIXTURE_SECRET = "not-for-containers";
  await assert.rejects(backend.resolve({ image, signal }), /pull failed/);
  const base = await backend.resolve({ image, pullCredential, signal });
  allowed = false;
  await assert.rejects(backend.resolve({ image, pullCredential, signal }), /pull failed/);
  allowed = true;

  const live = new Map<string, string>();
  const tracked: string[] = [];
  const scope = { image, baseDigest: base.digest, projectId: 101, taskId: "MR-A", environment: "go",
    version: randomBytes(32).toString("hex"), writable: true, dockerNetwork: "none", pullCredential,
    async track(name: string, uid: string) {
      const status = await docker("container", "inspect", "-f", "{{.Name}} {{.State.Status}}", uid);
      assert.equal(status.stdout.trim(), "/" + name + " created");
      live.set(uid, name);
      tracked.push(name.startsWith("project-tool-warm-") ? "warm" : "host");
      return async () => {
        assert.equal((await docker("ps", "-aq", "--filter", "id=" + uid)).stdout.trim(), "");
        assert.ok(live.delete(uid));
      };
    },
  };
  const blank = { baseId: base.baseId, scope, signal, script: "test -z \"$HTTP_PROXY\"", verify: "go version" };
  await assert.rejects(backend.prepare({ ...blank, scope: { ...scope, dockerNetwork: "host" } }), /network/);
  await assert.rejects(backend.prepare({ ...blank, script: "exit 7" }));
  await assert.rejects(backend.prepare({ ...blank, verify: "exit 1" }));
  assert.equal(live.size, 0);
  tracked.length = 0;
  const candidate = await backend.prepare(blank);
  const ref = { id: candidate.id, scope, signal };
  const parent = { id: candidate.id, version: scope.version, bytes: candidate.bytes, fullScript: blank.script };
  await assert.rejects(backend.prepare({ ...blank, parent, scope: { ...scope, projectId: 102 } }), /ownership mismatch/);
  await assert.rejects(backend.prepare({ ...blank, parent: { ...parent, version: "0".repeat(64) } }), /ownership mismatch/);
  const session = await backend.open(ref);
  try {
    assert.deepEqual(tracked, ["warm", "host", "host"]);
    assert.equal(live.size, 1);
    await assert.rejects(backend.remove(ref), /in use/);
    await assert.rejects(session.run({ files: [], initialize: "exit 1", writable: true, argv: ["true"], signal }),
      ProjectToolNotStartedError);
  } finally {
    await session.close();
  }
  // Simulate a fresh worker reclaiming the task container after loss of the original worker.
  const orphan = await backend.open(ref);
  try {
    assert.equal(live.size, 1);
    const [[uid, name]] = live;
    const recover = createDockerProjectTools(host).destroy!;
    await recover({ name, uid, signal });
    await recover({ name, uid, signal });
  } finally {
    await orphan.close();
    await backend.remove(ref);
  }
  assert.equal(live.size, 0);
  const network = "project-tool-isolated";
  const installLint = [
    'test -z "$HTTP_PROXY"',
    "curl --fail --silent --max-time 15 http://tool-feed:8080/lint.deb -o /tmp/lint.deb",
    "dpkg -i /tmp/lint.deb",
    "rm /tmp/lint.deb",
  ].join("\n");
  let cliEvidence: string[] = [];
  const evidence = process.env.VERIFY_TOOL_DEADLINE === "true" ? await verifyToolWait(backend, {
    kind: "docker", cli, image, pullCredential,
    async inspect(name, uid) {
      const { stdout } = await docker("container", "inspect", "-f", "{{.Name}} {{.State.Status}}", uid);
      assert.equal(stdout.trim(), "/" + name + " running");
      return { container: uid, status: "running" };
    },
  }) : await verifyToolScenario(backend, {
    kind: "docker", cli, image, helmImage, pullCredential, network, installLint,
    async disconnect() {
      // Both independent projects finish installing before the one synthetic feed goes away.
      cliEvidence = await verifyProjectRun(backend, { cli, image, pullCredential, network, installLint, signal,
        async disconnect() { await docker("rm", "-f", "tool-feed"); } });
    },
  });
  await docker("tag", registry + "/fixture/helm:current", registry + "/fixture/go:current");
  await docker("push", registry + "/fixture/go:current");
  const newer = await backend.resolve({ image, pullCredential, signal });
  assert.notEqual(newer.digest, base.digest);
  assert.equal((await docker("image", "ls", "-q", "ci-agent-project-tool")).stdout.trim(), "");
  assert.equal((await docker("ps", "-aq", "--filter", "name=project-tool-")).stdout.trim(), "");
  console.log(JSON.stringify({ backend: "docker", evidence, cliEvidence }, null, 2));
} finally {
  gate.close();
  gate.closeAllConnections();
  await rm(credential, { recursive: true, force: true });
}
