import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createConnection } from "node:net";
import { once } from "node:events";
import { runAxCodexSession } from "../docker/ax-codex-session-server.mjs";

describe("AX Codex Session app-server lifecycle", () => {
  it.each(["direct", "symlink"])("uses one credentialed server and cleans up its %s socket", async (mode) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ax-codex-session-test-"));
    try {
      const server = path.join(root, "server.mjs");
      const descriptor = path.join(root, "socket.json");
      await writeFile(server, `#!${process.execPath}
import { createServer } from "node:net";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
if (!process.argv.includes('approval_policy="never"') ||
    !process.argv.includes('sandbox_mode="danger-full-access"')) process.exit(3);
const socketPath = process.argv.at(-1).slice("unix://".length);
const listener = createServer(client => client.end(process.env.OPENAI_API_KEY));
const usesAlias = process.env.TEST_SOCKET_MODE === "symlink";
listener.listen(usesAlias ? socketPath + ".bound" : socketPath, () => {
  if (usesAlias) symlinkSync(socketPath + ".bound", socketPath);
});
process.on("SIGTERM", () => {
  if (existsSync(process.env.TEST_SESSION_CLIENT)) writeFileSync(process.env.TEST_SESSION_RECEIPT, "server stopped");
  listener.close();
});
`, { mode: 0o700 });
      const terminal = `
import { createConnection } from "node:net";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
if (process.env.OPENAI_API_KEY || process.env.HOME === process.cwd() ||
    process.env.CODEX_HOME !== process.env.HOME + "/.codex" ||
    process.env.XDG_CONFIG_HOME !== process.env.HOME + "/.config") process.exit(1);
if (!statSync(process.env.CODEX_HOME).isDirectory() || readdirSync(process.env.CODEX_HOME).length !== 0) process.exit(4);
const socketPath = process.env.CI_AGENT_AX_CODEX_SOCKET.slice("unix://".length);
const client = createConnection(socketPath);
const chunks = [];
client.on("data", chunk => chunks.push(chunk));
await once(client, "end");
if (Buffer.concat(chunks).toString() !== "synthetic-model-proof") process.exit(2);
writeFileSync(process.env.TEST_SESSION_CLIENT, socketPath);
`;
      const modelProof = "synthetic-model-proof";
      const result = await runAxCodexSession({
        executable: server, terminalCommand: [process.execPath, "--input-type=module", "-e", terminal],
        cwd: root, descriptorPath: descriptor,
        env: { ...process.env, HOME: root, OPENAI_API_KEY: modelProof,
          TEST_SOCKET_MODE: mode, TEST_SESSION_RECEIPT: path.join(root, "receipt"), TEST_SESSION_CLIENT: path.join(root, "client") },
      });
      expect(result).toBe(0);
      expect(await readFile(path.join(root, "receipt"), "utf8")).toBe("server stopped");
      const socket = await readFile(path.join(root, "client"), "utf8");
      await expect(readFile(socket)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(descriptor)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("owns only the app-server in the isolated credential Guest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ax-codex-auth-test-"));
    try {
      const server = path.join(root, "server.mjs");
      const descriptor = path.join(root, "socket.json");
      await writeFile(server, `#!${process.execPath}
import { createServer } from "node:net";
const listener = createServer(client => {
  client.end("ready", () => listener.close());
});
if (process.env.CODEX_EXEC_SERVER_URL !== "ws://127.0.0.1:42020") process.exit(3);
if (!process.argv.includes('shell_environment_policy.inherit="none"')) process.exit(4);
listener.listen(process.argv.at(-1).slice("unix://".length));
`, { mode: 0o700 });
      const running = runAxCodexSession({ executable: server, terminalCommand: undefined, cwd: root,
        descriptorPath: descriptor, env: { ...process.env, HOME: root, CODEX_EXEC_SERVER_URL: "ws://127.0.0.1:42020" } });
      void running.catch(() => {});
      const parsed = await vi.waitFor(async () => JSON.parse(await readFile(descriptor, "utf8")));
      const socket = createConnection(parsed.socketPath);
      socket.resume();
      await once(socket, "end");
      await expect(running).resolves.toBe(0);
      await expect(readFile(descriptor)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
