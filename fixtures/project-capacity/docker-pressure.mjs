import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { loadPackagedPlaywrightChromium, openPlaywrightBrowserSession } from "/opt/ci-agent/playwright-browser-session.mjs";
import { pressure } from "./pressure.mjs";

const cgroup = async file => (await readFile("/sys/fs/cgroup/" + file, "utf8")).trim();
const stat = async file => Object.fromEntries((await cgroup(file)).split("\n").map(line => line.split(" ")));
const [quota, period] = (await cgroup("cpu.max")).split(" ").map(Number);
const limit = Number(await cgroup("memory.max"));
assert.equal(quota / period, 1);
assert.equal(limit, 1024 ** 3);
const pids = async () => (await readdir("/proc")).filter(name => /^\d+$/.test(name)).sort();
async function sample() {
  const cpu = await stat("cpu.stat");
  return { bytes: Number(await cgroup("memory.current")), limit,
    processes: (await pids()).length, cpuUs: Number(cpu.usage_usec), throttledUs: Number(cpu.throttled_usec),
    oomKills: Number((await stat("memory.events")).oom_kill) };
}

const original = await pids();
const artifactRoot = await mkdtemp("/tmp/capacity-browser-");
const site = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html" }).end('<p id="marker">synthetic</p>');
});
let session, profile;
try {
  await once(site.listen(0, "127.0.0.1"), "listening");
  session = await openPlaywrightBrowserSession(await loadPackagedPlaywrightChromium(), {
    artifactRoot, sessionId: "capacity", chromiumSandbox: false,
  });
  assert.equal((await session.navigate("http://127.0.0.1:" + site.address().port)).status, 200);
  profile = await pressure({
    scope: "Docker runner cgroup", sample,
    browser: async () => assert.equal(await session.text("#marker"), "synthetic"),
    extractor: "/usr/local/lib/ci-agent/ci-agent-code-index.mjs",
  });
} finally {
  await session?.close();
  site.close();
  await rm(artifactRoot, { recursive: true, force: true });
}
for (let i = 0; i < 50 && (await pids()).length > original.length; i++) await sleep(100);
const after = await sample();
const peakBytes = Number(await cgroup("memory.peak"));
const released = (await pids()).join() === original.join();
console.log(JSON.stringify({ profile, cpu: quota / period, memoryBytes: limit, peakBytes, after, released }));
assert(released && peakBytes > 0 && !after.oomKills && profile.passed);
