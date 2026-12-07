#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

function launch(executable, args, options) {
  const child = spawn(executable, args, options);
  // Resolve both launch failures and exits so cleanup can observe every child.
  const result = new Promise(resolve => {
    child.once("error", error => resolve({ error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, result };
}

async function stop(process) {
  if (!process || !process.child.pid || process.child.exitCode !== null || process.child.signalCode !== null) return;
  process.child.kill("SIGTERM");
  const force = setTimeout(() => process.child.kill("SIGKILL"), 3_000);
  force.unref();
  try {
    await process.result;
  } finally {
    clearTimeout(force);
  }
}

async function waitForSocket(filename, server, signal) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    if (!server.child.pid || server.child.exitCode !== null || server.child.signalCode !== null) break;
    // Codex advertises the protected Unix listener through a rendezvous symlink.
    const socket = await stat(filename).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (socket?.isSocket()) return;
    await sleep(100, undefined, { signal });
  }
  throw new Error("AX Codex session app-server did not open its private socket");
}

/** Never return an exit while the app-server may write history.
 * @param {{ executable: string, overrides?: readonly string[], terminalCommand?: readonly string[],
 *   cwd: string, env: NodeJS.ProcessEnv, descriptorPath: string }} input
 */
export async function runAxCodexSession({ executable, overrides = [], terminalCommand, cwd, env, descriptorPath }) {
  // The sealed Session home exceeds the AF_UNIX path limit. Only the socket
  // and credential-free client home go under this short 0700 directory.
  const directory = await mkdtemp("/tmp/ci-agent-codex-");
  const socketPath = path.join(directory, "native.sock");
  const terminalHome = path.join(directory, "client");
  const terminalCodexHome = path.join(terminalHome, ".codex");
  const lifecycle = new AbortController();
  const onTerm = () => lifecycle.abort("SIGTERM");
  const onInt = () => lifecycle.abort("SIGINT");
  let server, terminal, descriptorWritten;
  let phase = "setup";
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  try {
    // A separate credential Guest never starts the terminal client.
    if (terminalCommand) await mkdir(terminalCodexHome, { recursive: true, mode: 0o700 });
    else if (!/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(env.CODEX_EXEC_SERVER_URL ?? "")) {
      throw new Error("AX isolated app-server requires a local executor relay");
    }
    lifecycle.signal.throwIfAborted();
    const socketUrl = `unix://${socketPath}`;
    // Match the existing interactive runner policy on the owning server.
    // Sending these permissions from the remote TUI rejects a resumed thread.
    const settings = [...overrides, 'approval_policy="never"', 'sandbox_mode="danger-full-access"']
      .flatMap(value => ["-c", value]);
    phase = "app-server-listen";
    server = launch(executable, [...settings, "app-server", "--listen", socketUrl], {
      cwd, env, stdio: "ignore",
    });
    await waitForSocket(socketPath, server, lifecycle.signal);
    phase = "descriptor";
    await chmod(socketPath, 0o600);
    await writeFile(descriptorPath, JSON.stringify({ socketPath, pid: server.child.pid }), { flag: "wx", mode: 0o600 });
    descriptorWritten = true;
    const stopping = new Promise(resolve => {
      if (lifecycle.signal.aborted) resolve(undefined);
      else lifecycle.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    if (!terminalCommand) {
      phase = "running";
      const ended = await Promise.race([server.result, stopping]);
      if (lifecycle.signal.aborted) return 128 + constants.signals[lifecycle.signal.reason];
      if (!ended || ended.error) throw new Error("AX isolated Codex app-server failed");
      return ended.signal ? 128 + constants.signals[ended.signal] : ended.code;
    }

    const terminalEnv = {
      ...env, HOME: terminalHome, CODEX_HOME: terminalCodexHome,
      XDG_CONFIG_HOME: path.join(terminalHome, ".config"), XDG_DATA_HOME: path.join(terminalHome, ".local/share"),
      CI_AGENT_AX_CODEX_SOCKET: socketUrl,
    };
    for (const key of ["CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_ACCESS_TOKEN", "CODEX_ACCESS_TOKEN"]) delete terminalEnv[key];
    phase = "terminal-launch";
    terminal = launch(terminalCommand[0], terminalCommand.slice(1), { cwd, env: terminalEnv, stdio: "inherit" });
    phase = "running";
    const ended = await Promise.race([
      terminal.result.then(exit => ({ terminal: true, exit })),
      server.result.then(exit => ({ terminal: false, exit })),
      stopping,
    ]);
    if (lifecycle.signal.aborted) return 128 + constants.signals[lifecycle.signal.reason];
    if (!ended?.terminal) throw new Error("AX Codex session app-server exited while the terminal was open");
    if (ended.exit.error) {
      phase = "terminal-launch";
      throw new Error("AX Codex session terminal failed to start");
    }
    if (ended.exit.code !== 0) process.stderr.write("AX Codex session supervisor failed phase=terminal-exit\n");
    return ended.exit.signal ? 128 + constants.signals[ended.exit.signal] : ended.exit.code;
  } catch (error) {
    if (lifecycle.signal.aborted) return 128 + constants.signals[lifecycle.signal.reason];
    process.stderr.write(`AX Codex session supervisor failed phase=${phase}\n`);
    throw error;
  } finally {
    try {
      try {
        if (descriptorWritten) await rm(descriptorPath, { force: true });
      } finally {
        await stop(terminal);
        await stop(server);
        await rm(directory, { recursive: true, force: true });
      }
    } finally {
      process.removeListener("SIGTERM", onTerm);
      process.removeListener("SIGINT", onInt);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { executables } = JSON.parse(await readFile("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
    const isolatedServer = process.argv[2] === "--isolated-server" && process.argv.length === 4;
    const overrides = JSON.parse(process.argv[isolatedServer ? 3 : 2]);
    process.exitCode = await runAxCodexSession({
      executable: executables.codex.path,
      overrides, terminalCommand: isolatedServer ? undefined : process.argv.slice(3),
      cwd: process.cwd(), env: process.env,
      descriptorPath: path.join(process.env.HOME, "native-app-server.json"),
    });
  } catch {
    // Native errors may contain configuration or private workspace data.
    console.error("AX Codex session could not start or maintain its private app-server");
    process.exitCode = 1;
  }
}
