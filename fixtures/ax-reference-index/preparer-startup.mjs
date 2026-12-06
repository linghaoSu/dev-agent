import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

const task = await readFile(new URL("./preparer-task.json", import.meta.url), "utf8");
const child = spawn("/opt/reference-index/ax-task-runner", ["--port", "18081"], {
  cwd: "/workspace", env: { ...process.env, AX_TASK_YAML: task, AX_WORKSPACES_YAML: "" },
  stdio: "inherit",
});
const exit = new Promise(resolve => child.once("exit", resolve));
const deadline = Date.now() + 15_000;
let ready = false;
try {
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const response = await fetch("http://127.0.0.1:18081/readyz", { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    if (response?.ok && await response.text() === "ok\n") {
      console.log("preparer fixture binary ready on port 18081");
      ready = true;
      break;
    }
    await setTimeout(100);
  }
  assert.ok(ready, "preparer fixture did not become ready");
} finally {
  child.kill();
  await exit;
}
