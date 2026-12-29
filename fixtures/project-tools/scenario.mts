import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { ProjectToolBackend, ProjectToolPullCredential, ProjectToolReference, ProjectToolSession } from "../../packages/runner/src/project-tools.ts";

const file = (path: string, body: string) => ({ path, content: Buffer.from(body).toString("base64"), executable: false });
const go = (n: number) => file("main.go", `package demo\nfunc count() int { return ${n} }\n`);
const chart = (version: string) => file("chart/Chart.yaml", `apiVersion: v2\nname: demo\nversion: ${version}\n`);
const manifest = file("chart/templates/config.yaml", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\n");
const original = [go(1), chart("invalid"), manifest, file("obsolete", "old")];
const corrected = [go(2), chart("1.0.0"), manifest];
const check = ["/bin/sh", "-ec", "test -f .cache/project-dependent; go tool compile -o /tmp/check.o main.go; golangci-lint run"];
const helmLint = ["helm", "lint", "chart"];
const initialize = "test ! -e .cache/project-dependent; mkdir -p .cache; touch .cache/project-dependent";
const firstLayer = 'test "$(cat /etc/fixture-go.conf)" = retained';
const verify = firstLayer + '\ntest "$(golangci-lint version)" = 1.0; test "$(cat /etc/fixture-lint.conf)" = enabled';
const tools = ["golangci-lint"];

/** Exercise two tool environments on identical, entirely synthetic task snapshots. */
export async function verifyToolScenario(backend: ProjectToolBackend, input: {
  image: string; helmImage: string; network?: string; installLint: string;
  pullCredential?: ProjectToolPullCredential; disconnect(): Promise<void>;
}) {
  const signal = AbortSignal.timeout(360_000);
  const artifacts: ProjectToolReference[] = [];
  const evidence: object[] = [];
  async function prepare(environment: string, image: string, script: string, probe: string, tools: string[] = [],
    previous?: ProjectToolReference & { bytes: number; fullScript: string }) {
    const { pullCredential } = input;
    const { baseId, digest } = await backend.resolve({ image, pullCredential, signal });
    const scope = { taskId: "MR-A", projectId: 101, environment, image, baseDigest: digest, dockerNetwork: input.network,
      version: randomBytes(32).toString("hex"), writable: true, pullCredential };
    const clean = "test ! -e /work/main.go; test ! -e /var/run/docker.sock; test -z \"$FIXTURE_SECRET\"";
    const delta = clean + "\n" + script;
    const fullScript = previous ? previous.fullScript + "\n" + delta : delta;
    const parent = previous && { id: previous.id, version: previous.scope.version, bytes: previous.bytes, fullScript };
    const artifact = await backend.prepare({ baseId, scope, signal, script: delta, verify: probe, tools, parent });
    const ref = { id: artifact.id, signal, scope };
    artifacts.push(ref);
    assert.ok(artifact.bytes > 0 && !artifact.temporary);
    if (parent) assert.equal(artifact.missReason, undefined, "expected an incremental installation");
    evidence.push({ environment, digest, bytes: artifact.bytes, installed: artifact.digests, incremental: !!parent });
    return { ...ref, bytes: artifact.bytes, digests: artifact.digests, fullScript };
  }
  async function withTool(ref: ProjectToolReference, taskId: string, action: (session: ProjectToolSession) => Promise<void>) {
    const writable = taskId === "MR-A";
    const session = await backend.open({ ...ref, scope: { ...ref.scope, taskId, writable, dockerNetwork: writable ? input.network : "none" } });
    try {
      await action({ ...session, async run(request) {
        const result = await session.run(request);
        evidence.push({ taskId, environment: ref.scope.environment, command: request.argv[0], exitCode: result.exitCode,
          stdout: result.stdout, stderr: result.stderr, changed: result.files?.map(f => f.path), deleted: result.deleted });
        return result;
      } });
    } finally {
      await session.close();
    }
  }
  try {
    const first = await prepare("go", input.image, "go version; echo retained > /etc/fixture-go.conf; chmod 644 /etc/fixture-go.conf", firstLayer);
    const helm = await prepare("helm", input.helmImage, "helm version --short", "helm version --short");
    const initial = { files: original, writable: true, signal };
    await withTool(first, "MR-A", async session => {
      const missing = await session.run({ ...initial, argv: check, initialize });
      assert.equal(missing.exitCode, 127);
      assert.match(missing.stderr, /golangci-lint/);
      assert.notEqual((await session.run({ ...initial, argv: ["sh", "-c", "command -v golangci-lint"] })).exitCode, 0);
    });
    await withTool(helm, "MR-A", async session => {
      assert.notEqual((await session.run({ ...initial, argv: helmLint })).exitCode, 0);
    });
    const installed = await prepare("go", input.image, firstLayer + "\n" + input.installLint, verify, tools, first);
    assert.match(installed.digests?.["golangci-lint"] ?? "", /^[a-f0-9]{64}$/);
    await input.disconnect();
    await withTool(installed, "MR-A", async session => {
      const failed = await session.run({ ...initial, argv: check, initialize });
      assert.equal(failed.exitCode, 1);
      assert.match(failed.stderr, /main.go/);
      const fixed = await session.run({ ...initial, argv: ["sh", "-ec",
        "sed -i 's/return 1/return 2/' main.go; sed -i 's/invalid/1.0.0/' chart/Chart.yaml; rm obsolete"] });
      assert.deepEqual(fixed.files, [chart("1.0.0"), go(2)]);
      assert.deepEqual(fixed.deleted, ["obsolete"]);
      assert.equal((await session.run({ ...initial, files: corrected, argv: check })).exitCode, 0);
    });
    await withTool(helm, "MR-A", async session => {
      assert.equal((await session.run({ ...initial, files: corrected, argv: helmLint })).exitCode, 0);
    });
    const proof = { ...installed, verify, tools };
    assert.equal(await backend.verify({ ...proof, digests: { "golangci-lint": "0".repeat(64) } }), false);
    for (const changed of [{ projectId: 102 }, { environment: "other" }, { baseDigest: "sha256:" + "f".repeat(64) }]) {
      assert.equal(await backend.verify({ ...proof, scope: { ...installed.scope, ...changed } }), false);
    }
    for (const taskId of ["MR-B", "Issue"]) {
      assert.equal(await backend.verify({ ...proof, scope: { ...installed.scope, taskId, writable: false } }), true);
      const request = { files: corrected, writable: true, signal };
      await withTool(installed, taskId, async session => {
        const readOnly = await session.run({ ...request, argv: ["sh", "-ec", "rm main.go; touch unexpected"], initialize });
        assert.equal(readOnly.exitCode, 0);
        assert.ok(!readOnly.files?.length && !readOnly.deleted?.length);
        assert.equal((await session.run({ ...request, argv: check })).exitCode, 0);
      });
      await withTool(helm, taskId, async session => {
        assert.equal((await session.run({ ...request, argv: helmLint })).exitCode, 0);
      });
    }
    return evidence;
  } finally {
    for (const ref of artifacts.reverse()) await backend.remove({ ...ref, signal: AbortSignal.timeout(30_000) });
  }
}
