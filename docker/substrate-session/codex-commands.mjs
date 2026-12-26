import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// This home belongs to one Session. An empty first launch must also stay empty on wake.
export async function installSessionInstructions(home, instructions = "") {
  const dir = join(home, ".codex");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid Session Codex home");
  await writeFile(join(dir, "AGENTS.md"), instructions, { flag: "wx", mode: 0o600 })
    .catch(error => { if (error.code !== "EEXIST") throw error; });
}

/** Codex 0.174 rejects explicit terminal permission overrides on a remote resume.
 * @param {string[]} modelSettings
 * @param {string} nativePath
 * @param {string} terminalPath
 * @param {string} [resume]
 */
export function codexSessionCommands(modelSettings, nativePath, terminalPath, resume) {
  const permissions = ["-a", "never", "-c", 'sandbox_mode="danger-full-access"'];
  const remote = ["--remote", `unix://${terminalPath}`];
  const cwd = ["-C", "/workspace"];
  return {
    server: [...permissions, ...modelSettings, "app-server", "--listen", `unix://${nativePath}`],
    // The private app-server restores the owned thread's permissions on resume.
    terminal: resume ? [...modelSettings, ...remote, "resume", resume, ...cwd]
      : [...permissions, ...modelSettings, ...remote, ...cwd],
  };
}
