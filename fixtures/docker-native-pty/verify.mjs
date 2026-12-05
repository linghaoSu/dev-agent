import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const image = process.env.FIXTURE_RUNNER_IMAGE;
assert(image && /@sha256:[a-f0-9]{64}$/.test(image));

const mounts = ["--mount", `type=bind,src=${process.cwd()}/docker/docker-session-pty.py,dst=/fixture-pty.py,readonly`];
const run = (...args) => execFileSync("docker", args, { timeout: 15_000, encoding: "utf8" }).trim();
const childSource = [
  "import os, sys",
  "def report(label):",
  "    size = os.get_terminal_size(0)",
  "    print(label, os.getpid(), size.columns, size.lines, flush=True)",
  "report('READY')",
  "for line in sys.stdin:",
  "    if line.strip() == 'stop': break",
  "    report('SIZE')",
].join("\n");
const command = ["python3", "/fixture-pty.py", "python3", "-u", "-c", childSource];

async function verify(mode, invocation) {
  const child = spawn("docker", invocation, { stdio: ["pipe", "pipe", "pipe"] });
  const complete = once(child, "close");
  const output = [], responses = [];
  createInterface({ input: child.stdout }).on("line", line => output.push(line));
  createInterface({ input: child.stderr }).on("line", line => responses.push(line));

  const signal = AbortSignal.timeout(20_000);
  const next = async (read) => {
    for (;;) {
      signal.throwIfAborted();
      const result = read();
      if (result !== undefined) return result;
      await delay(25, undefined, { signal });
    }
  };
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  const input = string => send({ type: "input", data: Buffer.from(string).toString("base64") });
  try {
    const ready = await next(() => output.map(line => /^READY (\d+) 120 40$/.exec(line)).find(Boolean));
    for (const [id, cols, rows] of [[1, 96, 28], [2, 132, 42]]) {
      send({ type: "resize", id, cols, rows });
      const receipt = JSON.parse(await next(() => responses.shift()));
      assert.deepEqual(receipt, { type: "resized", id, cols, rows });
      input("report\n");
      assert.equal(await next(() => {
        const index = output.findIndex(line => line.startsWith("SIZE "));
        if (index !== -1) return output.splice(index, 1)[0];
      }), `SIZE ${ready[1]} ${cols} ${rows}`);
    }
    input("stop\n");
    assert.deepEqual(await complete, [0, null]);
    console.log(`${mode}: same native process confirmed 120x40, 96x28 and 132x42; terminal closed`);
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await complete.catch(() => undefined);
  }
}

await verify("fresh Docker session", ["run", "--rm", "-i", "--platform", "linux/amd64", "--network", "none", ...mounts, "--entrypoint", command[0], image, ...command.slice(1)]);
const retained = run("run", "-d", "--platform", "linux/amd64", "--network", "none", ...mounts, "--entrypoint", "sleep", image, "120");
try {
  await verify("retained Docker session", ["exec", "-i", retained, ...command]);
  assert.equal(run("inspect", "--format", "{{.State.Running}}", retained), "true");
} finally {
  run("rm", "-f", retained);
}
