import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { startPlaywrightTaskSupervisor } from "/opt/ci-agent/playwright-task-supervisor.mjs";
import { cli, elapsed, measureOperations, origin, startSite } from "./operations.mjs";

const site = await startSite(process.env.FIXTURE_MARKER);
const artifactRoot = await mkdtemp("/tmp/playwright-operations-");
let supervisor;
try {
  const started = performance.now();
  supervisor = await startPlaywrightTaskSupervisor(undefined, {
    taskId: "docker-operations", artifactRoot, permittedOrigins: [origin], signal: new AbortController().signal,
    chromiumSandbox: false, recordVideo: true, captureFrames: true,
    configureContext: context => context.route("**/*", route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()),
  });
  const operations = await measureOperations(supervisor.env, elapsed(started));
  await assert.rejects(cli(supervisor.env, "open", "http://127.0.0.1:4174"), { code: 1, stderr: /outside this task/ });
  const { videoPath } = await supervisor.close();
  await assert.rejects(access(supervisor.env.CI_AGENT_PLAYWRIGHT_SOCKET), { code: "ENOENT" });
  const video = await readFile(join(artifactRoot, videoPath));
  assert.equal(video.subarray(0, 4).toString("hex"), "1a45dfa3");
  console.log(JSON.stringify({ operations, videoBytes: video.length }));
} finally {
  await supervisor?.close();
  site.close();
  await rm(artifactRoot, { recursive: true, force: true });
}
