import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { ControlledRuntimePlan } from "../task-control-types.ts";

// The wrapper checks the hash of the exact version-1 JSON bytes on recovery.
// Keep field order stable and the per-upload UUID outside the sealed request.
export type ControlledTaskRef = ControlledRuntimePlan["execution"]["task"];
export interface ControlledPrivateFile { path: string; content: Buffer | string; executable?: boolean }
interface ExecutionInput {
  executionId: string; workspace: string; command: string[]; cwd: string;
  env?: Record<string, string>; privateFiles: ControlledPrivateFile[];
  socksProxyUrl?: string;
}
export interface ControlledUpload {
  execution: ControlledRuntimePlan["execution"];
  request: string;
  socksProxy?: string;
}

function validateTaskRef(ref: ControlledTaskRef): void {
  for (const value of [ref.name, ref.atespace]) {
    if (typeof value !== "string" || value.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) {
      throw new Error("Controlled task name and atespace must be RFC 1123 labels (1–63 characters)");
    }
  }
}

export function controlledExecutionDirectory(workspace: string, executionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(executionId) || !validAbsolutePath(workspace)) throw new Error("Invalid controlled execution identity or workspace");
  return path.posix.join(workspace, ".ci-agent", "executions", executionId);
}

export function planControlledExecution(task: ControlledTaskRef, input: ExecutionInput): ControlledUpload {
  validateTaskRef(task);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.executionId) ||
      !validAbsolutePath(input.workspace) || !validAbsolutePath(input.cwd) ||
      !input.command.length || !input.command[0] ||
      input.command.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Invalid controlled execution input");
  }
  if (input.env && Object.entries(input.env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0"))) {
    throw new Error("Invalid controlled private environment");
  }
  if (input.env?.CI_AGENT_AX_SOCKS_PROXY_FILE !== undefined ||
      input.privateFiles.some((file) => file.path === "network/socks-proxy-url")) {
    throw new Error("SOCKS proxy must be passed as socksProxyUrl, not inside the execution request");
  }
  if (input.socksProxyUrl !== undefined &&
      (typeof input.socksProxyUrl !== "string" || !input.socksProxyUrl.trim() || /[\0\r\n]/.test(input.socksProxyUrl))) {
    throw new Error("Invalid controlled SOCKS proxy input");
  }
  const filePaths = new Set<string>();
  const files = input.privateFiles.map((file) => {
    if (!validPrivatePath(file.path) || filePaths.has(file.path) || !(typeof file.content === "string" || Buffer.isBuffer(file.content)) ||
        (file.executable !== undefined && typeof file.executable !== "boolean")) {
      throw new Error("Invalid or duplicate controlled private file");
    }
    filePaths.add(file.path);
    return { path: file.path, content: Buffer.from(file.content).toString("base64"),
      ...(file.executable === true ? { executable: true } : {}) };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const directory = controlledExecutionDirectory(input.workspace, input.executionId);
  const upload = path.posix.join(directory, "inputs", randomUUID());
  const request = JSON.stringify({
    version: 1, executionId: input.executionId, command: input.command, cwd: input.cwd,
    socksProxyFile: input.socksProxyUrl === undefined ? undefined : "socks-proxy-url",
    socksProxySha256: input.socksProxyUrl === undefined ? undefined : sha256(input.socksProxyUrl),
    env: input.env ? Object.fromEntries(Object.keys(input.env).sort().map((key) => [key, input.env![key]])) : undefined,
    files,
  });
  const requestPath = path.posix.join(upload, "request.json");
  return { execution: { task: { ...task }, executionId: input.executionId, requestHash: sha256(request), requestPath, directory }, request,
    ...(input.socksProxyUrl !== undefined ? { socksProxy: input.socksProxyUrl } : {}) };
}

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function validAbsolutePath(value: string): boolean { return typeof value === "string" && path.posix.isAbsolute(value) && !value.includes("\0"); }
function validPrivatePath(value: string): boolean {
  return typeof value === "string" && !!value && !value.includes("\0") && !value.includes("\\") &&
    !path.posix.isAbsolute(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

// Preserve the original wrapper command for sealed plans that reference the public cache.
function nodeGypCacheInitialization(home: string, cacheRoot?: string): string {
  const privateHome = path.posix.basename(home) === "private" ||
    (path.posix.basename(home) === "home" && path.posix.basename(path.posix.dirname(home)) === "private");
  if (!validPath(home) || !privateHome || (cacheRoot !== undefined && !validPath(cacheRoot))) {
    throw new Error("Invalid controlled native cache directory");
  }
  const command = ["node", "/opt/ci-agent/ax-workspace.mjs", "initialize-node-cache", home,
    ...(cacheRoot === undefined ? [] : [cacheRoot])].map(quote).join(" ");
  // A present but invalid asset must reach the initializer and fail closed, including symlinks.
  return `if [ -e /opt/ci-agent/node-gyp-headers ] || [ -L /opt/ci-agent/node-gyp-headers ]; then ${command}; fi`;
}

export function withControlledNodeGypCache(command: string[], home: string, cacheRoot?: string): string[] {
  if (!command.length || command.some(arg => typeof arg !== "string" || arg.includes("\0")) || !command[0]) {
    throw new Error("Invalid controlled native command");
  }
  return ["/bin/sh", "-c", `${nodeGypCacheInitialization(home, cacheRoot)} && exec ${command.map(quote).join(" ")}`];
}

function validPath(value: string): boolean {
  return typeof value === "string" && path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !/[\u0000-\u001f\u007f]/.test(value);
}
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
