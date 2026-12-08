import { spawn } from "node:child_process";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const codex = "/usr/local/bin/codex";
const control = "/run/ci-agent-selected-item-fixture";
const nativeDirectory = "/tmp/ci-agent-selected-item-native";
const socket = `unix://${nativeDirectory}/native.sock`;
const launch = (args, options) => {
  const child = spawn(codex, args, options);
  const exit = new Promise(resolve => {
    child.once("error", () => resolve(1));
    child.once("exit", code => resolve(code ?? 1));
  });
  return { child, exit };
};

// The test's fixed peer starts before the signed-in terminal submits either turn.
await writeFile(`${control}/wrapper-js-started`, "", { flag: "wx", mode: 0o644 });
await mkdir(nativeDirectory, { mode: 0o700 });
const server = launch(["-c", 'approval_policy="never"', "-c", 'sandbox_mode="danger-full-access"',
  "app-server", "--listen", socket], { stdio: "ignore" });
let terminal;
const stop = () => { terminal?.child.kill(); server.child.kill(); };
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
const waitFor = async pathname => {
  const wait = async () => {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      if (await stat(pathname).then(() => true, () => false)) return true;
      await delay(50);
    }
    return false;
  };
  if (await Promise.race([wait(), server.exit.then(() => false)]) !== true) throw new Error("Native Codex fixture peer was unavailable");
};
try {
  try {
    await waitFor(`${nativeDirectory}/native.sock`);
  } catch (error) {
    await writeFile(`${control}/native-failed`, "", { flag: "wx", mode: 0o644 });
    throw error;
  }
  await writeFile(`${control}/native-ready`, "", { flag: "wx", mode: 0o644 });
  await waitFor(`${control}/observer-ready`);
  const terminalHome = await mkdtemp("/tmp/selected-codex-tui-");
  await mkdir(`${terminalHome}/.codex`, { mode: 0o700 });
  const env = { ...process.env, HOME: terminalHome, CODEX_HOME: `${terminalHome}/.codex`,
    XDG_DATA_HOME: `${terminalHome}/.local/share`, XDG_CONFIG_HOME: `${terminalHome}/.config` };
  terminal = launch(["--remote", socket, "-C", process.cwd()], { env, stdio: "inherit" });
  process.exitCode = await Promise.race([terminal.exit, server.exit.then(() => 1)]);
} finally {
  stop();
}
