import path from "node:path";

/** Initialize only the new AX image's public cache; retained images keep their original command. */
export function axNodeGypCacheInitialization(home: string, cacheRoot?: string): string {
  const privateHome = path.posix.basename(home) === "private" ||
    (path.posix.basename(home) === "home" && path.posix.basename(path.posix.dirname(home)) === "private");
  if (!validPath(home) || !privateHome || (cacheRoot !== undefined && !validPath(cacheRoot))) {
    throw new Error("Invalid AX native cache directory");
  }
  const command = ["node", "/opt/ci-agent/ax-workspace.mjs", "initialize-node-cache", home,
    ...(cacheRoot === undefined ? [] : [cacheRoot])].map(quote).join(" ");
  // A present but invalid asset must reach the initializer and fail closed, including symlinks.
  return `if [ -e /opt/ci-agent/node-gyp-headers ] || [ -L /opt/ci-agent/node-gyp-headers ]; then ${command}; fi`;
}

export function withAxNodeGypCache(command: string[], home: string, cacheRoot?: string): string[] {
  if (!command.length || command.some(arg => typeof arg !== "string" || arg.includes("\0")) || !command[0]) {
    throw new Error("Invalid AX native command");
  }
  return ["/bin/sh", "-c", `${axNodeGypCacheInitialization(home, cacheRoot)} && exec ${command.map(quote).join(" ")}`];
}

function validPath(value: string): boolean {
  return typeof value === "string" && path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !/[\u0000-\u001f\u007f]/.test(value);
}
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
