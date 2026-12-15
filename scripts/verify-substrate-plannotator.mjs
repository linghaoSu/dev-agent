// Hosted-only black-box check in the exact production role, with --network none.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

const uidFile = "/run/ci-agent-trust/actor-uid";
await mkdir("/run/ci-agent-trust", { recursive: true });
for (const action of [process.argv[2]]) {
  const actorUid = randomUUID();
  await writeFile(uidFile, actorUid);
  const secret = () => "Bearer " + randomBytes(32).toString("base64url");
  const authorization = secret();
  const marker = randomUUID();
  const markdown = "# Approval\n\n" + marker + "\n";
  const planHash = createHash("sha256").update(markdown).digest("hex");
  const binding = { actorUid, artifactId: randomUUID(), planHash };
  // Simulate a slow first bind in the disposable stop fixture only.
  // The real CLI must still serve the exact plan and embedded HTML.
  if (action === "stop") {
    const cli = "/usr/local/bin/plannotator";
    await rename(cli, cli + ".real");
    await writeFile(cli, '#!/bin/sh\nsleep 10\nexec /usr/local/bin/plannotator.real "$@"\n', { mode: 0o755 });
  }
  const server = spawn("node", ["/opt/ci-agent/plannotator.mjs"], { stdio: ["ignore", "inherit", "inherit"] });
  // The fixture drops to the same uid as the role so it can reap a failed
  // run without CAP_KILL. Production has no supervising root test process.
  process.setgroups([]);
  process.setgid(65534);
  process.setuid(65534);
  const closed = once(server, "close");
  const watchdog = setTimeout(() => server.kill("SIGKILL"), 45_000);
  async function call(op, args = {}, bearer = authorization) {
    const r = await fetch("http://127.0.0.1/ci-agent/plannotator/" + op, {
      method: "POST", signal: AbortSignal.timeout(op === "open" ? 40_000 : 18_000), redirect: "error",
      headers: { authorization: bearer, "content-type": "application/json" },
      body: JSON.stringify({ ...binding, ...args }),
    });
    if (r.ok) {
      assert.equal(r.headers.get("x-ci-agent-actor-uid"), actorUid);
      assert.equal(r.headers.get("x-ci-agent-plan-hash"), planHash);
      assert.equal(r.headers.get("x-ci-agent-artifact-id"), binding.artifactId);
    }
    return r;
  }
  try {
    let ready = false;
    for (let i = 0; i < 60 && server.exitCode === null; i++) {
      const r = await call("open", { markdown }, "").catch(() => null);
      if (r?.status === 404) { ready = true; break; }
      await wait(100);
    }
    assert.ok(ready, "Role failed to bind");
    const proc = await readFile("/proc/" + server.pid + "/status", "utf8");
    assert.match(proc, /^Uid:\s+65534\s+65534/m);
    assert.match(proc, /^CapEff:\s+0+$/m);
    assert.equal((await call("open", { markdown, actorUid: randomUUID() })).status, 404);
    assert.equal((await call("open", { markdown: marker })).status, 400);
    assert.equal((await call("open", { markdown })).status, 204);
    assert.equal((await call("open", { markdown })).status, 204);
    const read = { method: "GET", path: "/api/plan" };
    assert.equal((await call("request", read, secret())).status, 404);
    assert.equal((await call("request", { ...read, artifactId: randomUUID() })).status, 404);
    assert.equal((await call("request", { ...read, planHash: "b".repeat(64) })).status, 404);
    for (const path of ["/api/file", "//example.com", "/api/../", "/api/approve"]) {
      assert.equal((await call("request", { ...read, path })).status, 400);
    }
    const html = await call("request", { method: "GET", path: "/" });
    assert.equal(html.status, 200);
    assert.match(html.headers.get("content-type"), /text\/html/);
    const page = await html.text();
    console.log("Embedded page bytes", Buffer.byteLength(page));
    assert.ok(/plannotator/i.test(page));
    const plan = await call("request", read);
    assert.equal(plan.status, 200);
    const result = await plan.json();
    assert.ok(result.plan.includes(marker));
    assert.deepEqual(result, { plan: result.plan, mode: "annotate", gate: true, renderAs: "markdown",
      sharingEnabled: false, agentTerminal: { enabled: false } });
    assert.equal((await call("request", { method: "POST", path: "/api/deny", body: "{}" })).status, 400);
    const head = await call("request", { ...read, method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    if (action === "stop") {
      assert.equal((await call("stop")).status, 204);
    } else {
      const body = JSON.stringify(action === "approve" ? {} : {
        feedback: marker + "\n\nClarify rollback",
        annotations: [{ id: "selection", originalText: marker, text: "Clarify rollback" }],
      });
      const decision = await call("request", { method: "POST", path: "/api/" + action, body });
      assert.ok(decision.ok);
      assert.deepEqual(await decision.json(), { ok: true });
    }
    assert.equal((await closed)[0], 0);
    console.log("Plannotator Actor smoke passed", action);
  } finally {
    clearTimeout(watchdog);
    if (server.exitCode === null && !server.signalCode) server.kill("SIGKILL");
    await closed;
  }
}
