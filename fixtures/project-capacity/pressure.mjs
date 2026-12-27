// Shared by a network-disabled Docker runner and the disposable gVisor browser Actor.
// Only the fixed request stream and loopback model are synthetic.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chown, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const timeout = 30_000;
const now = () => Math.round(performance.now());
const workloads = ["browser", "index", "model"];

async function index(extractor) {
  const root = await mkdtemp("/tmp/capacity-index-");
  try {
    const dir = root + "/src", out = root + "/result.gz";
    await mkdir(dir);
    await writeFile(dir + "/tsconfig.json", JSON.stringify({
      compilerOptions: { module: "ESNext", moduleResolution: "bundler", noLib: true, types: [] },
      include: ["*.ts"],
    }));
    await writeFile(dir + "/sum.ts", "export function sum(a: number, b: number) { return a + b; }");
    for (let i = 0; i < 16; i++) {
      await writeFile(dir + "/use" + i + ".ts", 'import { sum } from "./sum"; export function use() { return sum(1, 2); }');
    }
    await writeFile(root + "/request.json", JSON.stringify({ dir, out, fallbackTypescript: "/opt/ci-agent-hover" }));
    if (process.getuid() === 0) await chown(root, 1000, 1000);
    const { stdout } = await promisify(execFile)(process.execPath, [extractor, root + "/request.json"], {
      timeout, uid: 1000, gid: 1000, env: { PATH: process.env.PATH, HOME: root },
    });
    const report = JSON.parse(stdout);
    assert(report.ok && report.stats.symbols >= 17 && report.stats.edges >= 16);
    const { files } = JSON.parse(gunzipSync(await readFile(out)));
    assert.equal(Object.keys(files).length, 17);
    assert(Object.values(files).every(file => !file.note));
  } finally { await rm(root, { recursive: true, force: true }); }
}

// A private PID namespace is required. Guest RSS can include shared pages more
// than once and is not a worker cgroup measurement.
export async function guestSample() {
  const pids = (await readdir("/proc")).filter(name => /^\d+$/.test(name));
  const rss = await Promise.all(pids.map(async pid => {
    const text = await readFile("/proc/" + pid + "/status", "utf8").catch(() => "");
    return Number(/^VmRSS:\s+(\d+) kB$/m.exec(text)?.[1] ?? 0) * 1024;
  }));
  return { bytes: rss.reduce((a, b) => a + b, 0) || null, processes: pids.length };
}

async function phase(name, parallel, kinds, calls, sample) {
  const readings = [await sample()];
  let active = true;
  const monitor = (async () => {
    while (active) {
      await sleep(50);
      if (active) readings.push(await sample());
    }
  })();
  // All requests arrive at once. A wave never issues two commands to the
  // same browser owner. Record fixture dispatch separately from the real
  // Worker and PostgreSQL claim timings in mixed.json.
  const started = now(), requests = [];
  for (let i = 0; i < kinds.length; i += parallel) {
    const wave = kinds.slice(i, i + parallel).map(async kind => {
      const sent = now();
      let first = null, correct = false;
      try {
        await calls[kind](() => { first ??= now(); });
        first ??= now();
        correct = true;
      } catch { /* Report the operation, never child process output. */ }
      const serviceMs = now() - sent;
      return { kind, queueMs: sent - started, firstResponseMs: first === null ? null : first - started,
        serviceMs, ok: correct && serviceMs <= timeout };
    });
    requests.push(...await Promise.all(wave));
  }
  const drainedMs = now() - started;
  active = false;
  await monitor;
  const end = await sample();
  readings.push(end);
  const failed = requests.filter(request => !request.ok).length;
  const peakBytes = Math.max(...readings.map(row => row.bytes ?? 0)) || null;
  return { name, parallel, requests, drainedMs, failed, errorRate: failed / requests.length,
    sampledPeakBytes: peakBytes, peakProcesses: Math.max(...readings.map(row => row.processes)),
    endBytes: end.bytes, ...(end.limit && { remainingBytes: end.limit - end.bytes,
      cpuUs: end.cpuUs - readings[0].cpuUs, throttledUs: end.throttledUs - readings[0].throttledUs,
      oomKills: end.oomKills - readings[0].oomKills }),
    passed: failed === 0 && end.oomKills === readings[0].oomKills };
}

export async function pressure({ browser, extractor, sample, scope }) {
  const model = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/synthetic") return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    response.write("data: ready\n\n");
    setImmediate(() => response.end("data: [DONE]\n\n"));
  });
  await once(model.listen(0, "127.0.0.1"), "listening");
  const url = "http://127.0.0.1:" + model.address().port + "/synthetic";
  const calls = {
    browser, index: () => index(extractor),
    async model(first) {
      const response = await fetch(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(timeout) });
      assert.equal(response.status, 200);
      let text = "";
      for await (const chunk of response.body) { first(); text += Buffer.from(chunk).toString(); }
      assert.equal(text, "data: ready\n\ndata: [DONE]\n\n");
    },
  };
  const phases = [];
  try {
    for (const kind of workloads) phases.push(await phase(kind, 1, [kind, kind], calls, sample));
    for (const parallel of [1, 2, 3]) {
      if (phases.some(row => !row.passed)) break;
      phases.push(await phase("mixed", parallel, [...workloads, ...workloads], calls, sample));
    }
    phases.push(await phase("recovery", 1, workloads, calls, sample));
  } finally { await promisify(model.close.bind(model))(); }
  const remainingIndexes = (await readdir("/tmp")).filter(name => name.startsWith("capacity-index-")).length;
  const miss = phases.find(row => !row.passed);
  const passed = !miss && !remainingIndexes;
  const availability = phases.every(row => row.sampledPeakBytes !== null);
  return { scope, phases, remainingIndexes, passed, externalModelCalls: 0, serviceBudgetMs: timeout,
    firstMiss: miss ? { name: miss.name, parallel: miss.parallel } : null,
    isolatedStart: passed && availability ? 1 : null,
    fallback: passed && availability ? "last verified single-operation baseline" : "retain current settings",
    appliesToDeployment: false };
}
