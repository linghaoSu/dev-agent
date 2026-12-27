// Executed in a disposable network-disabled Linux container. Only aggregate
// counters leave it. The workload never navigates to a project or a model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";

const [cpu, memoryMiB, pages] = process.argv.slice(2).map(Number);
const cgroup = async name => (await readFile("/sys/fs/cgroup/" + name, "utf8")).trim();
const [quota, period] = (await cgroup("cpu.max")).split(" ").map(Number);
assert.equal(quota / period, cpu);
assert.equal(Number(await cgroup("memory.max")), memoryMiB * 1024 ** 2);
assert([1, 2].includes(pages));
const chromium = await loadPackagedPlaywrightChromium();
const started = performance.now();
const browser = await chromium.launch({ channel: "chromium", headless: true, chromiumSandbox: false, timeout: 30_000 });
try {
  const results = await Promise.all(Array.from({ length: pages }, async (_, i) => {
    const page = await browser.newPage();
    await page.setContent("<main>" + "<span>ready</span>".repeat(2000) + "</main>");
    await page.evaluate(n => { document.title = String(n); }, i);
    assert.equal(await page.locator("span").count(), 2000);
    assert((await page.screenshot()).length > 0);
    assert.equal(await page.title(), String(i));
    return Math.round(performance.now() - started);
  }));
  const peakBytes = Number(await cgroup("memory.peak"));
  const cpuStats = Object.fromEntries((await cgroup("cpu.stat")).split("\n").map(line => line.split(" ")));
  assert(peakBytes > 0);
  assert.match(await cgroup("memory.events"), /^oom_kill 0$/m);
  console.log(JSON.stringify({ cpu, memoryMiB, pages, peakBytes, cpuUseUs: Number(cpuStats.usage_usec),
    throttledUs: Number(cpuStats.throttled_usec), completedMs: results }));
} finally { await browser.close(); }
