/** Codex 0.174 rejects explicit terminal permission overrides on a remote resume.
 * @param {string[]} modelSettings
 * @param {string} nativePath
 * @param {string} terminalPath
 * @param {string} [resume]
 */
export function codexSessionCommands(modelSettings, nativePath, terminalPath, resume) {
  const permissions = ["-a", "never", "-c", 'sandbox_mode="workspace-write"',
    "-c", "sandbox_workspace_write.network_access=true"];
  const remote = ["--remote", `unix://${terminalPath}`];
  const cwd = ["-C", "/workspace"];
  return {
    server: [...permissions, ...modelSettings, "app-server", "--listen", `unix://${nativePath}`],
    // The private app-server restores the owned thread's permissions on resume.
    terminal: resume ? [...modelSettings, ...remote, "resume", resume, ...cwd]
      : [...permissions, ...modelSettings, ...remote, ...cwd],
  };
}
