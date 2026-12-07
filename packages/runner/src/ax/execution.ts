import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import type { AxExecutionIdentity } from "@ci-agent/shared";
import { isNonZeroAxUuid, validateAxTaskRef, type AxTaskRef } from "./client.ts";
import { AxGuestClient, type AxOutputOffsets } from "./guest.ts";
import { buildCodexEvidenceCommand, buildRunnerCommand, type RunnerCommandOptions } from "../commands.ts";
import { buildGitLabAuthPreflightRunnerCommand, buildInteractiveRunnerCommand, playwrightTaskOwnerArgs } from "../launch-command.ts";
import { TaskExecutionUnconfirmedError, type RunnerPlaywrightPolicy } from "../agent-runner.ts";
import { withAxNodeGypCache } from "./node-gyp-cache.ts";
export { axNodeGypCacheInitialization, withAxNodeGypCache } from "./node-gyp-cache.ts";

/** Persist this descriptor before StartProcess; losing its reply must not lose identity. */
export type AxExecution = AxExecutionIdentity;

export interface AxPrivateFile { path: string; content: Buffer | string; executable?: boolean }

export interface AxExecutionInput {
  executionId: string; workspace: string; command: string[]; cwd: string; prompt?: string;
  env?: Record<string, string>; privateFiles?: AxPrivateFile[]; stdinMode?: "interactive";
  playwright?: true;
  pairedSessionDeadline?: number;
  /**
   * Upstream SOCKS proxy URL (may carry credentials). It travels as its own
   * input file next to request.json, named by `socksProxyFile` and bound by
   * `socksProxySha256`; docker/ax-execute.mjs reads and deletes it before any
   * execution effect and refuses the URL inside the request (env pointer
   * CI_AGENT_AX_SOCKS_PROXY_FILE or private file network/socks-proxy-url),
   * because request.json stays readable to the command for recovery.
   */
  socksProxyUrl?: string;
}

/** Secret-bearing upload stays in memory; persist only execution before provisioning. */
export interface AxExecutionUpload {
  execution: AxExecution;
  request: string;
  prompt?: string;
  socksProxy?: string;
}

/** Name of the proxy input file inside the upload directory (see AxExecutionInput.socksProxyUrl). */
export const AX_SOCKS_PROXY_INPUT = "socks-proxy-url";
export const AX_INTERACTIVE_HANDOFF = "terminal-handoff";
const AX_INTERACTIVE_HANDOFF_PENDING = AX_INTERACTIVE_HANDOFF + ".pending";

export function axExecutionDirectory(workspace: string, executionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(executionId) || !validAbsolutePath(workspace)) throw new Error("Invalid AX execution identity or workspace");
  return path.posix.join(workspace, ".ci-agent", "executions", executionId);
}

export function axBrowserArtifactEnvironment(env: Record<string, string> | undefined, directory: string): Record<string, string> {
  if (!env?.SELENIUM_REMOTE_URL || !env.BROWSER_TASK_ARTIFACT_DIR) return {};
  return { BROWSER_TASK_ARTIFACT_DIR: path.posix.join(directory, "browser-artifacts") };
}

export async function prepareAxAgentExecution(
  guest: AxGuestClient,
  task: AxTaskRef,
  input: Omit<RunnerCommandOptions, "mode" | "supportsYolo"> & {
    executionId: string; executionRoot: string; projectPath: string; sourceBranch?: string; prompt: string;
    installNativeCodeGraph?: boolean;
    playwrightBrowser?: RunnerPlaywrightPolicy & { taskId: string };
    env?: Record<string, string>; privateFiles?: AxPrivateFile[]; socksProxyUrl?: string;
  },
  signal?: AbortSignal,
): Promise<AxExecution> {
  const directory = axExecutionDirectory(input.executionRoot, input.executionId);
  const repository = path.posix.resolve(input.workspace);
  if (directory === repository || directory.startsWith(`${repository}/`)) throw new Error("AX private execution state must be outside the repository");
  const browser = input.playwrightBrowser;
  if (browser && (browser.proxyUrl !== "http://127.0.0.1:17891" ||
      input.executionRoot !== "/workspace/.ci-agent-runtime" || !/^agent-[a-f0-9]{64}$/.test(input.executionId))) {
    throw new Error("AX browser pilot requires an ordinary sealed Guest agent and its isolated proxy");
  }
  const browserArtifactRoot = path.posix.join(directory, "browser-artifacts");
  const codeGraphAgent = input.installNativeCodeGraph && (input.agent === "codex" || input.agent === "claude" || input.agent === "opencode")
    ? input.agent : undefined;
  const command = withAxNodeGypCache(buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({ ...input, mode: "nonInteractive", supportsYolo: true }), {
    consumePromptStdin: true, workspace: input.workspace,
    checkAgentExecutable: true,
    axNativeCodeGraph: codeGraphAgent,
    ...(browser ? { foregroundOwner: playwrightTaskOwnerArgs({
      ...browser, artifactRoot: browserArtifactRoot, createArtifactRoot: true,
    }) } : {}),
  }), path.posix.join(directory, "private"));
  return prepareAxExecution(guest, task, {
    ...input, workspace: input.executionRoot, command, cwd: input.workspace, privateFiles: input.privateFiles ?? [],
    ...(browser ? { playwright: true } : {}),
    env: { GITLAB_PROJECT: input.projectPath,
      ...(input.sourceBranch ? { GITLAB_PROJECT_BRANCH: input.sourceBranch } : {}),
      ...input.env,
      ...(browser ? { BROWSER_TASK_ARTIFACT_DIR: browserArtifactRoot } : axBrowserArtifactEnvironment(input.env, directory)),
      HOME: path.posix.join(directory, "private"), CI_AGENT_RUNNER_AGENT: input.agent },
  }, signal);
}

/** This path never runs GitLab's auth preflight or carries the normal runner environment. */
export function prepareAxCodexEvidenceExecution(
  guest: AxGuestClient, task: AxTaskRef, input: {
    executionId: string; executionRoot: string; workspace: string; prompt: string;
    executable?: string; modelConfig?: string[]; codexAuth: AxPrivateFile; proxyEnv?: Record<string, string>; socksProxyUrl?: string;
  }, signal?: AbortSignal,
): Promise<AxExecution> {
  const directory = axExecutionDirectory(input.executionRoot, input.executionId);
  const home = path.posix.join(directory, "private");
  if (path.posix.resolve(input.workspace) === directory || directory.startsWith(`${path.posix.resolve(input.workspace)}/`) ||
      input.codexAuth.path !== ".codex/auth.json") throw new Error("Invalid AX question workspace or native credential");
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];
  const proxyEnv = Object.fromEntries(proxyKeys.flatMap(key => {
    const value = input.proxyEnv?.[key];
    return value === undefined ? [] : [[key, value]];
  }));
  const allowed = ["HOME", "CODEX_HOME", ...proxyKeys.filter(key => input.socksProxyUrl || Object.hasOwn(proxyEnv, key))];
  const cleanEnv = ['exec env -i PATH=/usr/local/bin:/usr/bin:/bin DISABLE_AUTOUPDATER=1', ...allowed.map(key => key + '="$' + key + '"'), '"$@"'].join(" ");
  return prepareAxExecution(guest, task, {
    executionId: input.executionId, workspace: input.executionRoot, cwd: input.workspace, prompt: input.prompt,
    command: ["/bin/sh", "-c", cleanEnv, "ax-codex-question",
      ...buildCodexEvidenceCommand({ executable: input.executable, workspace: input.workspace, config: input.modelConfig })],
    env: { HOME: home, CODEX_HOME: path.posix.join(home, ".codex"), CI_AGENT_RUNNER_AGENT: "codex", ...proxyEnv },
    privateFiles: [input.codexAuth], socksProxyUrl: input.socksProxyUrl,
  }, signal);
}

export async function prepareAxExecution(
  guest: AxGuestClient,
  task: AxTaskRef,
  input: AxExecutionInput,
  signal?: AbortSignal,
): Promise<AxExecution> {
  const upload = planAxExecution(task, input);
  await uploadAxExecution(guest, upload, signal);
  return upload.execution;
}

/** Pure planning lets Session ownership precede every native side effect. */
export function planAxExecution(task: AxTaskRef, input: AxExecutionInput): AxExecutionUpload {
  validateAxTaskRef(task);
  if ((input.stdinMode !== undefined && input.stdinMode !== "interactive") ||
      (input.stdinMode === "interactive" && input.prompt !== undefined)) {
    throw new Error("AX interactive input cannot also consume a prompt file");
  }
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.executionId) ||
      !validAbsolutePath(input.workspace) || !validAbsolutePath(input.cwd) ||
      !input.command.length || !input.command[0] ||
      input.command.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Invalid AX execution input");
  }
  if (input.env && Object.entries(input.env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0"))) {
    throw new Error("Invalid AX private environment");
  }
  if (input.env?.CI_AGENT_AX_SOCKS_PROXY_FILE !== undefined ||
      input.privateFiles?.some((file) => file.path === "network/socks-proxy-url")) {
    throw new Error("AX SOCKS proxy must be passed as socksProxyUrl, not inside the execution request");
  }
  if (input.socksProxyUrl !== undefined &&
      (typeof input.socksProxyUrl !== "string" || !input.socksProxyUrl.trim() || /[\0\r\n]/.test(input.socksProxyUrl))) {
    throw new Error("Invalid AX SOCKS proxy input");
  }
  const filePaths = new Set<string>();
  const files = input.privateFiles?.map((file) => {
    if (!validPrivatePath(file.path) || filePaths.has(file.path) || !(typeof file.content === "string" || Buffer.isBuffer(file.content)) ||
        (file.executable !== undefined && typeof file.executable !== "boolean")) {
      throw new Error("Invalid or duplicate AX private file");
    }
    filePaths.add(file.path);
    return { path: file.path, content: Buffer.from(file.content).toString("base64"),
      ...(file.executable === true ? { executable: true } : {}) };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const directory = axExecutionDirectory(input.workspace, input.executionId);
  // Guest WriteFile truncates. Unique uploads cannot overwrite another launch's
  // input; only the bridge's exclusive started.json arbitrates the stable attempt.
  const upload = path.posix.join(directory, "inputs", randomUUID());
  const request = JSON.stringify({
    version: 1, executionId: input.executionId, command: input.command, cwd: input.cwd,
    ...(input.playwright ? { playwright: true } : {}),
    pairedSessionDeadline: input.pairedSessionDeadline,
    stdinMode: input.stdinMode,
    stdinFile: input.prompt === undefined ? undefined : "prompt.txt",
    stdinSha256: input.prompt === undefined ? undefined : sha256(input.prompt),
    socksProxyFile: input.socksProxyUrl === undefined ? undefined : AX_SOCKS_PROXY_INPUT,
    socksProxySha256: input.socksProxyUrl === undefined ? undefined : sha256(input.socksProxyUrl),
    env: input.env ? Object.fromEntries(Object.keys(input.env).sort().map((key) => [key, input.env![key]])) : undefined,
    files,
  });
  const requestPath = path.posix.join(upload, "request.json");
  return { execution: { task: { ...task }, executionId: input.executionId, requestHash: sha256(request), requestPath, directory,
    ...(input.playwright ? { playwright: true } : {}) },
    request, ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.socksProxyUrl !== undefined ? { socksProxy: input.socksProxyUrl } : {}) };
}

export async function uploadAxExecution(guest: Pick<AxGuestClient, "writeFile">, upload: AxExecutionUpload, signal?: AbortSignal): Promise<void> {
  validateAxExecution(upload.execution);
  if (sha256(upload.request) !== upload.execution.requestHash) throw new Error("AX upload differs from its planned request hash");
  let request;
  try { request = JSON.parse(upload.request); }
  catch { throw new Error("Invalid AX upload request"); }
  if (!request || request.executionId !== upload.execution.executionId ||
      request.stdinSha256 !== (upload.prompt === undefined ? undefined : sha256(upload.prompt)) ||
      request.socksProxySha256 !== (upload.socksProxy === undefined ? undefined : sha256(upload.socksProxy))) {
    throw new Error("AX upload differs from its planned execution input");
  }
  const ref = upload.execution.task;
  const inputs = path.posix.dirname(upload.execution.requestPath);
  // request.json goes last, so ax-execute never sees a request whose inputs are missing.
  if (upload.socksProxy !== undefined) await guest.writeFile(ref, path.posix.join(inputs, AX_SOCKS_PROXY_INPUT), upload.socksProxy, signal);
  if (upload.prompt !== undefined) await guest.writeFile(ref, path.posix.join(path.posix.dirname(upload.execution.requestPath), "prompt.txt"), upload.prompt, signal);
  await guest.writeFile(ref, upload.execution.requestPath, upload.request, signal);
}

/** Upload private launch inputs before persisting the descriptor and starting a Session process. */
export async function prepareAxInteractiveExecution(
  guest: AxGuestClient,
  task: AxTaskRef,
  input: Omit<RunnerCommandOptions, "mode" | "supportsYolo" | "interactiveSingleProcess"> & {
    executionId: string; executionRoot: string; projectPath: string; sourceBranch?: string;
    env?: Record<string, string>; privateFiles?: AxPrivateFile[]; socksProxyUrl?: string;
    terminalHandoff?: string;
    codexSessionServer?: true;
  },
  signal?: AbortSignal,
): Promise<AxExecution> {
  const upload = planAxInteractiveExecution(task, input);
  await uploadAxExecution(guest, upload, signal);
  return upload.execution;
}

/** Persist Session ownership before uploading private launch inputs. */
export function planAxInteractiveExecution(task: AxTaskRef, input: Parameters<typeof prepareAxInteractiveExecution>[2]): AxExecutionUpload {
  return planAxTerminal(task, input);
}

/** One split terminal per dedicated Guest. Its launch is sealed before the relay starts. */
export const AX_CODEX_WORKSPACE_RELAY_PORT = 42_019;
export const AX_CODEX_CREDENTIAL_EXECUTOR_RELAY_PORT = 42_020;

/** The split workspace only receives the address of its own local scoped relay. */
export function planAxRemoteCodexTerminal(task: AxTaskRef, input: {
  executionId: string; workspace: string; executionRoot: string; projectPath: string; sourceBranch?: string;
  terminalHandoff: string; threadId?: string; pairedSessionDeadline?: number;
}): AxExecutionUpload {
  const { threadId, executionId, workspace, executionRoot, projectPath, sourceBranch, terminalHandoff } = input;
  if (threadId !== undefined && !isNonZeroAxUuid(threadId)) throw new Error("Invalid AX Codex thread identity");
  return planAxTerminal(task, {
    agent: "codex", executionId, workspace, executionRoot, projectPath, sourceBranch, terminalHandoff,
    ...(threadId ? { codexResumeSessionId: threadId } : { codexInteractiveFresh: true }),
  }, `ws://127.0.0.1:${AX_CODEX_WORKSPACE_RELAY_PORT}`, input.pairedSessionDeadline);
}

/** The app-server launch belongs only to the separate credential Guest. */
export function planAxCredentialCodexServer(task: AxTaskRef, input: {
  executionId: string; executionRoot: string; workspace: string;
  configOverrides?: string[]; env: Record<string, string>; privateFiles: AxPrivateFile[]; socksProxyUrl?: string;
  pairedSessionDeadline?: number;
}): AxExecutionUpload {
  const { executionId, executionRoot, workspace, env, privateFiles, socksProxyUrl } = input;
  if (executionRoot !== "/workspace" || !/^session-app-server-[a-f0-9]{64}$/.test(executionId) ||
      !/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(workspace) ||
      [".", ".."].includes(path.posix.basename(workspace))) throw new Error("Invalid AX isolated Codex app-server scope");
  const home = path.posix.join(axExecutionDirectory(executionRoot, executionId), "private");
  return planAxExecution(task, {
    executionId, workspace: executionRoot, cwd: workspace, privateFiles, pairedSessionDeadline: input.pairedSessionDeadline,
    command: ["node", "/opt/ci-agent/ax-codex-session-server.mjs", "--isolated-server", JSON.stringify(input.configOverrides ?? [])],
    env: { ...env, CI_AGENT_RUNNER_AGENT: "codex", HOME: home, CODEX_HOME: path.posix.join(home, ".codex"),
      CODEX_EXEC_SERVER_URL: `ws://127.0.0.1:${AX_CODEX_CREDENTIAL_EXECUTOR_RELAY_PORT}` },
    ...(socksProxyUrl !== undefined ? { socksProxyUrl } : {}),
  });
}

function planAxTerminal(task: AxTaskRef, input: Parameters<typeof prepareAxInteractiveExecution>[2], relayUrl?: string,
  pairedSessionDeadline?: number): AxExecutionUpload {
  const directory = axExecutionDirectory(input.executionRoot, input.executionId);
  const repository = path.posix.resolve(input.workspace);
  if (directory === repository || directory.startsWith(`${repository}/`)) throw new Error("AX private execution state must be outside the repository");
  const withCodexServer = input.codexSessionServer === true;
  if (withCodexServer && input.agent !== "codex") throw new Error("AX native Session server requires Codex");
  const remoteTerminal = withCodexServer || relayUrl !== undefined;
  const nativeCommand = buildRunnerCommand({ ...input, mode: "interactive", supportsYolo: true, interactiveSingleProcess: !remoteTerminal });
  const nativeArgs = remoteTerminal ? nativeCommand.slice(1).filter(arg => arg !== "--yolo") : [];
  const remoteCommand = relayUrl !== undefined ? [nativeCommand[0]!, "--remote", relayUrl, ...nativeArgs] : withCodexServer
    ? ["/bin/sh", "-c", 'executable="$1"; shift; exec "$executable" --remote "$CI_AGENT_AX_CODEX_SOCKET" "$@"',
      // A remote resume rejects permission overrides on the TUI. The app-server owns them.
      "ax-codex-connect", nativeCommand[0]!, ...nativeArgs]
    : nativeCommand;
  const privateHome = path.posix.join(directory, "private");
  const privateFiles = [...(input.privateFiles ?? [])];
  let launchCommand = remoteCommand;
  if (input.terminalHandoff !== undefined) {
    if (input.agent !== "codex" || !/^[a-f0-9]{32}$/.test(input.terminalHandoff)) throw new Error("Invalid AX Session terminal handoff");
    privateFiles.push({ path: AX_INTERACTIVE_HANDOFF_PENDING, content: input.terminalHandoff });
    // The ordinary interactive wrapper runs its preflight before exec'ing
    // this command. Move the exact sealed marker atomically, then replace this
    // shell with the normal launcher. An unavailable hint does not stop Codex.
    const publishAndExec = ['/usr/bin/mv -T -- "$1" "$2" 2>/dev/null || :', "shift 2", 'exec "$@"'].join("\n");
    launchCommand = ["/bin/sh", "-c", publishAndExec, "ax-terminal-handoff",
      path.posix.join(privateHome, AX_INTERACTIVE_HANDOFF_PENDING), path.posix.join(privateHome, AX_INTERACTIVE_HANDOFF), ...remoteCommand];
  }
  // The managed app-server uses the TUI's real exit status to decide whether the Session started.
  const terminalLauncher = buildInteractiveRunnerCommand(launchCommand, input.workspace, undefined, { reportChildExit: remoteTerminal });
  // Let the paired wrapper deliver TERM directly to the managed PTY owner.
  if (pairedSessionDeadline !== undefined) terminalLauncher[2] = `exec ${terminalLauncher[2]}`;
  const terminalCommand = withAxNodeGypCache(terminalLauncher, privateHome);
  const command = withCodexServer
    ? ["node", "/opt/ci-agent/ax-codex-session-server.mjs", JSON.stringify(input.codexConfigOverrides ?? []), ...terminalCommand]
    : terminalCommand;
  return planAxExecution(task, {
    executionId: input.executionId, workspace: input.executionRoot, cwd: input.workspace, command,
    stdinMode: "interactive", privateFiles, pairedSessionDeadline,
    ...(input.socksProxyUrl !== undefined ? { socksProxyUrl: input.socksProxyUrl } : {}),
    env: { GITLAB_PROJECT: input.projectPath,
      ...(input.sourceBranch ? { GITLAB_PROJECT_BRANCH: input.sourceBranch } : {}),
      ...input.env, HOME: path.posix.join(directory, "private"), CI_AGENT_RUNNER_AGENT: input.agent },
  });
}

/** Caller must durably save starting state and then the returned processId; never retry a lost launch reply. */
export function startAxInteractiveExecution(guest: AxGuestClient, execution: AxExecution, timeoutMs: number, signal?: AbortSignal) {
  validateAxExecution(execution);
  return guest.startProcess(execution.task, {
    command: ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash],
    cwd: path.posix.dirname(execution.requestPath), timeoutMs, stdin: true,
  }, signal);
}

/** No implicit retry or backend fallback. Caller persists the returned processId. */
export function startAxExecution(guest: Pick<AxGuestClient, "startProcess">, execution: AxExecution, timeoutMs: number, signal?: AbortSignal) {
  validateAxExecution(execution);
  return guest.startProcess(execution.task, {
    command: ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash],
    cwd: path.posix.dirname(execution.requestPath), timeoutMs,
  }, signal);
}

export async function followAxExecution(
  guest: AxGuestClient,
  execution: AxExecution,
  processId: string,
  options: Parameters<AxGuestClient["followProcess"]>[2],
): Promise<{ exitCode: number; offsets: AxOutputOffsets }> {
  validateAxExecution(execution);
  const followed = await guest.followProcess(execution.task, processId, options);
  const result = await recoverAxExecution(guest, execution, { ...options, offsets: followed.offsets });
  if (!result || result.exitCode !== followed.process.exitCode) {
    throw new TaskExecutionUnconfirmedError("AX process exited without a matching durable execution result; execution is unconfirmed");
  }
  return result;
}

/** Recover even without a guest processId; absence means unconfirmed, never success. */
export async function recoverAxExecution(
  guest: AxGuestClient,
  execution: AxExecution,
  options: {
    offsets?: AxOutputOffsets;
    onConfirmedExit?: (exitCode: number) => void | Promise<void>;
    signal?: AbortSignal;
    onOutput?: (source: "stdout" | "stderr", data: Buffer, offsets: AxOutputOffsets) => void | Promise<void>;
  } = {},
): Promise<{ exitCode: number; offsets: AxOutputOffsets } | undefined> {
  validateAxExecution(execution);
  const offsets = { stdout: options.offsets?.stdout ?? 0, stderr: options.offsets?.stderr ?? 0 };
  if (Object.values(offsets).some((offset) => !Number.isSafeInteger(offset) || offset < 0)) {
    throw new Error("AX output offsets must be non-negative safe integers");
  }
  const result = await readAxExecutionReceipt(guest, execution, options.signal);
  if (!result) return undefined;
  await options.onConfirmedExit?.(result.exitCode);
  // result.json is published only after both logs finish. Missing/truncated logs
  // are errors, so persisted offsets cannot hide loss of output on recovery.
  for (const source of ["stdout", "stderr"] as const) {
    let read = 0;
    const initial = offsets[source];
    for await (const chunk of guest.readFile(execution.task, path.posix.join(execution.directory, `${source}.log`), options.signal)) {
      const data = chunk.subarray(Math.max(0, initial - read));
      read += chunk.length;
      if (!data.length) continue;
      const next = { ...offsets, [source]: offsets[source] + data.length };
      await options.onOutput?.(source, data, next);
      offsets[source] = next[source];
    }
    if (read < initial) throw new Error("AX durable output is shorter than its persisted offset");
  }
  return { exitCode: result.exitCode, offsets };
}

/** Reads the same execution identity and exit envelope without retrieving tool output. */
export async function readAxExecutionReceipt(
  guest: Pick<AxGuestClient, "readFile">,
  execution: AxExecution,
  signal?: AbortSignal,
): Promise<{ exitCode: number; outputLimitExceeded?: true } | undefined> {
  validateAxExecution(execution);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of guest.readFile(execution.task, path.posix.join(execution.directory, "result.json"), signal)) {
      size += chunk.length;
      if (size > 16_384) throw new Error("AX execution result is too large");
      chunks.push(chunk);
    }
  } catch (error) {
    if (isAxReadFileNotFoundError(error)) return undefined;
    throw error;
  }
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (result?.version !== 1 || result.executionId !== execution.executionId || result.requestHash !== execution.requestHash ||
      !Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255 ||
      (result.outputLimitExceeded !== undefined && result.outputLimitExceeded !== true) ||
      result.playwrightClosed !== execution.playwright) {
    throw new Error("Invalid AX execution result identity or exit code");
  }
  return { exitCode: result.exitCode, ...(result.outputLimitExceeded ? { outputLimitExceeded: true } : {}) };
}

export function isAxReadFileNotFoundError(error: unknown): boolean {
  return isAxGrpcNotFoundError(error);
}

/** Exactly a gRPC NOT_FOUND status from a Guest call; any other failure (or a plain Error) is not one. */
export function isAxGrpcNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === grpc.status.NOT_FOUND;
}

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function validAbsolutePath(value: string): boolean { return typeof value === "string" && path.posix.isAbsolute(value) && !value.includes("\0"); }
function validPrivatePath(value: string): boolean {
  return typeof value === "string" && !!value && !value.includes("\0") && !value.includes("\\") &&
    !path.posix.isAbsolute(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
export function validateAxExecution(execution: AxExecution): void {
  validateAxTaskRef(execution.task);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(execution.executionId) || !/^[a-f0-9]{64}$/.test(execution.requestHash) ||
      !validAbsolutePath(execution.requestPath) || !validAbsolutePath(execution.directory) ||
      (execution.playwright !== undefined && execution.playwright !== true) ||
      (execution.guestRole !== undefined && execution.guestRole !== "project-reference-preparer")) {
    throw new Error("Invalid AX execution descriptor");
  }
}
