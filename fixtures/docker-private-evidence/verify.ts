import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runDockerPrivateEvidence } from "../../packages/runner/src/docker-private-evidence.ts";

const exec = promisify(execFile);
const run = async (...args: string[]) => (await exec("docker", args, { timeout: 10_000 })).stdout.trim();
const network = "private-evidence-fixture";
const provider = "private-evidence-provider";
const image = process.env.EVIDENCE_FIXTURE_IMAGE!;
const key = "synthetic-scoped-responses-key";
const marker = "selected-old-side-synthetic-symbol";
const prompt = `Question: What changed? Fixed evidence: old side, src/example.ts:12: ${marker}`;
const runtime = { image, network, responsesBaseUrl: `http://${provider}:8080/v1`, apiKey: key };
const task = { taskId: "synthetic-task", attemptId: "initial", prompt, timeoutMs: 45_000 };

async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error("Timed out waiting for the synthetic Responses server");
}
function activeContainers() {
  return run("ps", "-a", "-q", "--no-trunc", "--filter", "name=dev-agent-private-evidence-");
}
async function requestCount() {
  return (await run("logs", provider)).split("\n").filter(line => line === "private-evidence-request-accepted").length;
}
try {
  await run("network", "create", "--internal", network);
  await run("run", "-d", "--name", provider, "--network", network, "--entrypoint", "node", image, "/fixture/provider.mjs");
  await until(() => run("exec", provider, "node", "-e",
    "fetch(\"http://127.0.0.1:8080/health\").then(r=>{if(r.status!==204)process.exitCode=1},()=>{process.exitCode=1})")
    .then(() => true, () => false));

  const capture = runDockerPrivateEvidence(runtime, task);
  let captureError: unknown;
  capture.catch(error => { captureError = error; });
  await until(async () => {
    if (captureError) throw captureError;
    const rejection = (await run("logs", provider)).split("\n").find(line => /^rejected-fixture-request bearer=(?:true|false) evidence=(?:true|false) tools=(?:true|false)$/.test(line));
    if (rejection) throw new Error(rejection);
    return await requestCount() === 1;
  });
  const id = await activeContainers();
  assert.match(id, /^[a-f0-9]{64}$/);
  const [state] = JSON.parse(await run("inspect", id));
  assert.equal(state.Id, id);
  assert.equal(state.Image, image);
  assert.equal(state.Config.User, "65534:65534");
  assert.equal(state.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(state.HostConfig.CapDrop, ["ALL"]);
  assert.deepEqual(state.HostConfig.SecurityOpt, ["no-new-privileges"]);
  assert.equal(state.HostConfig.LogConfig.Type, "none");
  assert.deepEqual(Object.keys(state.NetworkSettings.Networks), [network]);
  assert.equal((state.Mounts ?? []).filter((mount: { Type: string }) => mount.Type === "bind" || mount.Type === "volume").length, 0);
  assert(!JSON.stringify(state).includes(key));
  assert(!JSON.stringify(state).includes(marker));
  await run("exec", provider, "touch", "/tmp/release-provider");
  const result = await capture;
  assert.equal(result.answer, `The fixed old-side symbol is ${marker}.`);
  assert.deepEqual(result.receipt, {
    backend: "docker", taskId: task.taskId, attemptId: task.attemptId,
    inputSha256: createHash("sha256").update(prompt).digest("hex"),
    imageId: image, containerId: id, exitCode: 0, removed: true,
  });
  assert.equal(await activeContainers(), "");

  // The second process is cancelled only after a verified native Responses request.
  await run("exec", provider, "rm", "/tmp/release-provider");
  const abort = new AbortController();
  const cancelled = runDockerPrivateEvidence(runtime, { ...task, attemptId: "cancelled", signal: abort.signal });
  cancelled.catch(() => {});
  await until(async () => await requestCount() === 2);
  abort.abort();
  await assert.rejects(cancelled, /^Error: Private Docker evidence failed at Codex execution$/);
  assert.equal(await activeContainers(), "");
  console.log(`docker-private-evidence container=${id} image=${image} result=verified cancelled_container=removed`);
} finally {
  const remaining = await activeContainers().catch(() => "");
  for (const id of remaining.split("\n").filter(Boolean)) await run("rm", "-f", id).catch(() => "");
  await run("rm", "-f", provider).catch(() => "");
  await run("network", "rm", network).catch(() => "");
}
