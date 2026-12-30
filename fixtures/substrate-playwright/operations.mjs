import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";

export const origin = "http://127.0.0.1:4173";
export const cli = (env, ...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args,
  { env: { PATH: process.env.PATH, ...env }, uid: 1000, gid: 1000, timeout: 30_000 });

export async function startSite(marker) {
  assert.match(marker, /^substrate-playwright-[0-9]+-[0-9]+$/);
  const site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
    <style>body{margin:0} #proof{width:96px;height:64px;background:#1257b0}
    input[type=password]{position:absolute;left:120px;top:20px;width:100px;height:40px;background:red}</style>
    <div id="proof"></div><p id="marker">${marker}</p><input type="password" value="synthetic">
    <input id="field"><button id="apply">Apply</button><p id="result"></p>
    <script>
      let count = 0;
      document.querySelector("#apply").onclick = () => {
        document.querySelector("#result").textContent = ++count + ":" + document.querySelector("#field").value;
      };
    </script>`));
  await once(site.listen(4173, "127.0.0.1"), "listening");
  return site;
}

export const elapsed = start => Math.round((performance.now() - start) * 100) / 100;

// Measure complete CLI calls. Docker launches on open, the Actor warms Chromium before ready.
export async function measureOperations(env, ownerReadyMs, stage = () => {}) {
  stage("open");
  const started = performance.now();
  const opened = await cli(env, "open", origin);
  const openMs = elapsed(started);
  const result = JSON.parse(opened.stdout);
  assert.equal(result.status, 200);
  assert.ok(result.screenshotPath);
  const current = async () => {
    const status = JSON.parse((await cli(env, "status")).stdout);
    const pages = JSON.parse((await cli(env, "pages")).stdout);
    assert.ok(status.active && status.sessionId);
    assert.equal(status.batch, true);
    assert.equal(pages.length, 1);
    assert.ok(pages[0].active && pages[0].id);
    return { sessionId: status.sessionId, pageId: pages[0].id };
  };
  stage("before session");
  const initial = await current();
  const rounds = [], batchRounds = [];
  // Alternate which mode leads each pair. Only this live page holds the cumulative click count.
  const order = Array(5).fill(["single", "batch", "batch", "single"]).flat();
  for (const [index, mode] of order.entries()) {
    const clicks = index + 1;
    stage("step-" + clicks + "-" + mode);
    const value = "synthetic-" + clicks;
    const expected = clicks + ":" + value;
    const commands = [["fill", "#field", value], ["click", "#apply"], ["text", "#result"]];
    if (mode === "batch") {
      const args = JSON.stringify(commands);
      const start = performance.now();
      const answer = await cli(env, "batch", args);
      const totalMs = elapsed(start);
      assert.equal(answer.stdout.trimEnd().split("\n").at(-1), expected);
      batchRounds.push({ clicks, totalMs });
      continue;
    }
    const fill = performance.now();
    await cli(env, ...commands[0]);
    const fillMs = elapsed(fill);
    const click = performance.now();
    await cli(env, ...commands[1]);
    const clickMs = elapsed(click);
    const text = performance.now();
    const answer = await cli(env, ...commands[2]);
    const textMs = elapsed(text);
    const totalMs = elapsed(fill);
    assert.equal(answer.stdout.trim(), expected);
    rounds.push({ clicks, fillMs, clickMs, textMs, totalMs });
  }
  const click = ["click", "#apply"];
  const batch = (...steps) => cli(env, "batch", JSON.stringify(steps));
  stage("preflight");
  await assert.rejects(batch(click, ["text", false]), { code: 1, stdout: "", stderr: /Invalid browser batch/ });
  stage("execution failure");
  await assert.rejects(batch(click, ["focus", "missing"], click), error => {
    stage("stop check code=" + (error.code === 1) + " stdout=" + (error.stdout === "{}\n") +
      " stderr=" + /Browser command failed/.test(error.stderr));
    return error.code === 1 && error.stdout === "{}\n" && /Batch stopped at step 2 of 3: Browser command failed/.test(error.stderr);
  });
  stage("verify count");
  const clicks = (await cli(env, "text", "#result")).stdout.trim();
  stage("count " + Number(clicks.split(":")[0]));
  assert.equal(clicks, (order.length + 1) + ":synthetic-" + order.length);
  stage("after session");
  assert.deepEqual(await current(), initial);
  return { ownerReadyMs, openMs, rounds, batchRounds, sameSession: true, samePage: true,
    capability: true, preflightAndStop: true, haltedAt: 2, finalClickCount: order.length + 1 };
}
