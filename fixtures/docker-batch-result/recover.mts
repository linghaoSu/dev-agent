import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { readDockerBatchResult } from "../../packages/runner/src/docker-batch-result.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const image = process.env.FIXTURE_RUNNER_IMAGE;
assert(image && /^ghcr\.io\/linghaosu\/dev-agent-runner@sha256:[a-f0-9]{64}$/u.test(image));
const docker = (...args: string[]) => execFileSync("docker", args, {
  encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
}).trim();
const attempt = randomUUID();
const command = `
  const fs = require("node:fs");
  fs.writeFileSync("/tmp/fixture-started", "once", { flag: "wx" });
  process.stdout.write("started\\n");
  const timer = setInterval(() => {
    if (!fs.existsSync("/tmp/fixture-release")) return;
    clearInterval(timer);
    process.stdout.write("finished\\n");
    process.stderr.write("separate stderr\\n");
    process.exitCode = 17;
  }, 25);
`;
const id = docker("container", "create", "--network", "none", "--restart", "no", "--log-driver", "json-file",
  "--log-opt", "mode=blocking", "--label", `io.dev-agent.batch-attempt=${attempt}`,
  "--entrypoint", "/usr/local/bin/node", image, "-e", command);
let observer: ReturnType<typeof spawn> | undefined;
try {
  assert.match(id, /^[a-f0-9]{64}$/u);
  assert.equal(docker("container", "start", id), id);
  observer = spawn("docker", ["container", "logs", "--follow", id], { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
  const first = once(observer.stdout!, "data");
  const disconnected = once(observer, "close");
  const [marker] = await first;
  assert.equal(marker.toString(), "started\n");
  observer.kill();
  await disconnected;
  assert.equal(docker("container", "inspect", "--format", "{{.State.Running}}", id), "true");

  const binding = {
    containerId: id, imageId: docker("container", "inspect", "--format", "{{.Image}}", id), attempt,
    startedAt: docker("container", "inspect", "--format", "{{.State.StartedAt}}", id),
  };
  let owner = "first";
  const claim = (caller: string) => async () => assert.equal(caller, owner, "observation owner changed");
  assert.equal(await readDockerBatchResult(binding, claim("first")), undefined);
  owner = "second";
  await assert.rejects(readDockerBatchResult(binding, claim("first")), /observation owner changed/u);
  await assert.rejects(readDockerBatchResult({ ...binding, attempt: randomUUID() }, claim("second")), /identity/u);
  docker("container", "exec", id, "/usr/bin/touch", "/tmp/fixture-release");
  for (let attempts = 0; docker("container", "inspect", "--format", "{{.State.Running}}", id) === "true"; attempts++) {
    assert(attempts < 80, "original container failed to exit");
    await sleep(100);
  }
  const result = await readDockerBatchResult(binding, claim("second"));
  assert(result);
  assert.equal(result.exitCode, 17);
  assert.equal(result.stdout.toString(), "started\nfinished\n");
  assert.equal(result.stderr.toString(), "separate stderr\n");
  let checks = 0;
  await assert.rejects(readDockerBatchResult(binding, async () => {
    if (++checks === 2) owner = "third";
    await claim("second")();
  }), /observation owner changed/u);
  assert.equal(checks, 2);
  assert.equal(docker("container", "inspect", "--format", "{{.Id}} {{.State.StartedAt}}", id), `${id} ${binding.startedAt}`);
  console.log(`image=${image} container=${id} observer-disconnected=true starts=1 exact-exit=17 separate-streams=true stale-owner-refused=true`);
} finally {
  observer?.kill();
  docker("container", "rm", "--force", id);
}
assert.throws(() => docker("container", "inspect", id));

for (const sample of [
  { maxSize: "1m", bytes: 32, error: /complete log retention is unconfirmed/u },
  { maxSize: undefined, bytes: 9 * 1024 * 1024, error: /exceeds its read budget/u },
]) {
  const sampleId = docker("container", "create", "--network", "none", "--restart", "no", "--log-driver", "json-file",
    ...(sample.maxSize ? ["--log-opt", `max-size=${sample.maxSize}`] : []), "--log-opt", "mode=blocking", "--label", `io.dev-agent.batch-attempt=${attempt}`,
    "--entrypoint", "/usr/local/bin/node", image, "-e", `process.stdout.write("x".repeat(${sample.bytes}))`);
  try {
    docker("container", "start", sampleId);
    assert.equal(docker("container", "wait", sampleId), "0");
    const binding = {
      containerId: sampleId, imageId: docker("container", "inspect", "--format", "{{.Image}}", sampleId), attempt,
      startedAt: docker("container", "inspect", "--format", "{{.State.StartedAt}}", sampleId),
    };
    await assert.rejects(readDockerBatchResult(binding, async () => {}), sample.error);
  } finally {
    docker("container", "rm", "--force", sampleId);
  }
  assert.equal(docker("container", "ls", "--all", "--quiet", "--no-trunc", "--filter", `id=${sampleId}`), "");
}
console.log("rotation-rejected=true oversize-rejected=true containers-reaped=true");
