import path from "node:path";
import type { AgentName } from "@ci-agent/shared";
import { axExecutionDirectory, type AxPrivateFile } from "../../../../../../packages/runner/src/ax/execution.ts";
import type { AppConfig } from "../../../config.ts";
import { assertInjectionUnderEnforce, type CredentialInjection } from "../../../credential-injection.ts";
import { credentialFilesFor, CURSOR_API_KEY_FILE, OPENCODE_AUTH_FILE } from "../../../credential-storage.ts";
import { credentialContainerDir, credentialDirEnvKey } from "../../../runner-options.ts";
import { readPrivateSourceFile as readAxPrivateSourceFile } from "../../../private-source-file.ts";

export { readAxPrivateSourceFile };

/**
 * Snapshot native auth only; never copy a shared credential home's sessions or plugins.
 *
 * `socksProxyUrl` is the configured upstream SOCKS proxy (it may carry
 * credentials). Callers pass it to the execution as `socksProxyUrl`; the runner
 * writes it as its own input file bound by hash. It is never part of `env` or
 * `privateFiles`, which travel inside the execution request.
 */
export async function prepareAxCredentialFiles(input: {
  config: AppConfig; agent: AgentName; executionRoot: string; executionId: string;
  injection?: CredentialInjection; actualProvider: string;
}): Promise<{ env: Record<string, string>; privateFiles: AxPrivateFile[]; socksProxyUrl?: string }> {
  const { config, agent } = input;
  const injection = input.injection;
  assertInjectionUnderEnforce(injection, input.actualProvider);
  if (injection && injection.agent !== agent) throw new Error("AX credential agent does not match task agent");
  // A resolved proxy credential has no native files. It must not read global auth.
  if (injection && !injection.hostDir) return { env: {}, privateFiles: [] };
  const source = injection ? injection.serverDir : credentialContainerDir(agent, config);
  if (!source || !path.isAbsolute(source)) throw new Error("AX credential directory is not server-readable");
  const home = path.posix.join(axExecutionDirectory(input.executionRoot, input.executionId), "private");
  const relativeDir = { codex: ".codex", claude: ".claude", opencode: ".config/opencode", cursor: ".cursor" }[agent];
  const env: Record<string, string> = { [credentialDirEnvKey(agent)]: `${home}/${relativeDir}` };
  if (agent === "opencode") {
    env.XDG_DATA_HOME = `${home}/.local/share`;
    env.XDG_CONFIG_HOME = `${home}/.config`;
  }
  if (agent === "cursor") env.XDG_CONFIG_HOME = `${home}/.cursor`;
  const privateFiles: AxPrivateFile[] = [];
  for (const file of credentialFilesFor(agent)) {
    const content = await readAxPrivateSourceFile(source, file);
    if (content === undefined) continue;
    const target = axCredentialPrivatePath(agent, file);
    privateFiles.push({ path: target, content });
    // AX bypasses the Docker entrypoint that normally exports this file's value.
    if (agent === "cursor" && file === CURSOR_API_KEY_FILE) {
      const key = content.toString("utf8").replace(/\n+$/, "");
      if (key.includes("\0")) throw new Error("Invalid AX Cursor API key");
      if (key) env.CURSOR_API_KEY = key;
    }
  }
  if (!privateFiles.length) throw new Error("AX native credential files are missing");
  const socksProxyUrl = await readAxSocksProxyUrl(config);
  return { env, privateFiles, ...(socksProxyUrl !== undefined ? { socksProxyUrl } : {}) };
}

/**
 * The configured upstream SOCKS proxy URL for an AX execution, or undefined
 * outside AX or without one. Pass it as `socksProxyUrl` to the execution; never
 * place it in `env` or `privateFiles` (ax-execute rejects those forms). Errors
 * never echo the URL, which may carry credentials.
 */
export async function readAxSocksProxyUrl(config: AppConfig): Promise<string | undefined> {
  // Only AX executions call this; `ax` exists whenever AX is loaded (main backend, or the 2.9 rollout under docker).
  if (!config.ax?.socksProxyFile) return undefined;
  const file = config.ax.socksProxyFile;
  const content = await readAxPrivateSourceFile(path.dirname(file), path.basename(file), 4096);
  if (!content) throw new Error("AX SOCKS proxy private file is missing");
  // A secret file conventionally ends with a newline; anything else multi-line is malformed.
  const url = content.toString("utf8").replace(/[\r\n]+$/, "");
  if (!url.trim() || /[\0\r\n]/.test(url)) throw new Error("AX SOCKS proxy private file is malformed");
  return url;
}

export function axCredentialPrivatePath(agent: AgentName, file: string): string {
  if (!credentialFilesFor(agent).includes(file)) throw new Error("Invalid AX native credential filename");
  const directory = { codex: ".codex", claude: ".claude", opencode: ".config/opencode", cursor: ".cursor" }[agent];
  return agent === "opencode" && file === OPENCODE_AUTH_FILE
    ? ".local/share/opencode/auth.json" : `${directory}/${file.split(path.sep).join("/")}`;
}
