import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareAxCredentialFiles, readAxSocksProxyUrl } from "../apps/server/src/runtime/ax/credentials/ax-credential-files.ts";
import { AX_SOCKS_PROXY_INPUT, planAxExecution } from "../packages/runner/src/ax/execution.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { credentialFilesFor } from "../apps/server/src/credential-storage.ts";

describe("AX native credential transfer", () => {
  let root: string;
  beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "ax-credentials-"))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  // Enforce: the files come from the resolved credential's own server directory
  // (here `root`), handed over as the injection, never from a global home.
  const config = () => ({ ...loadConfig({ CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, OPENCODE_CONFIG_DIR: root, CURSOR_CONFIG_DIR: root }),
    credentialsRoot: root, credentialsRootHost: "/host/credentials" });
  const injectionFor = (agent: "codex" | "claude" | "opencode" | "cursor") => ({ credentialId: `enforce-system-${agent}`, agent,
    method: "oauth" as const, hostDir: `/host/credentials/enforce-system-${agent}`, serverDir: root });
  const input = (agent: "codex" | "claude" | "opencode" | "cursor" = "codex") => ({ config: config(), agent, injection: injectionFor(agent),
    executionRoot: `${root}/runtime`, executionId: "agent-1", actualProvider: "native" });
  async function put(file: string, content = "private-auth") {
    await mkdir(path.dirname(`${root}/${file}`), { recursive: true });
    await writeFile(`${root}/${file}`, content);
  }

  it.each(["codex", "claude", "opencode", "cursor"] as const)("maps only %s auth into a private HOME that its CLI can read", async (agent) => {
    for (const file of credentialFilesFor(agent)) await put(file);
    await put("sessions/unrelated.json", "other-user-history");
    await put("plugins/unrelated/config.json", "other-plugin-key");
    const transferred = await prepareAxCredentialFiles(input(agent));
    expect(transferred.privateFiles).toHaveLength(credentialFilesFor(agent).length);
    expect(JSON.stringify(transferred)).not.toContain("other-user-history");
    expect(JSON.stringify(transferred)).not.toContain("other-plugin-key");
    const directory = `${root}/runtime/.ci-agent/executions/agent-1`;
    const home = `${directory}/private`;
    await mkdir(directory, { recursive: true });
    const probe = `const fs=require('node:fs');const p=require('node:path');
const agent=${JSON.stringify(agent)};const env=process.env;
const file=agent==='codex'?p.join(env.CODEX_HOME,'auth.json'):agent==='claude'?p.join(env.CLAUDE_CONFIG_DIR,'settings.json'):agent==='opencode'?p.join(env.XDG_DATA_HOME,'opencode/auth.json'):p.join(env.XDG_CONFIG_HOME,'cursor/auth.json');
const content=fs.readFileSync(file,'utf8');
console.log(JSON.stringify({content,mode:fs.statSync(file).mode&511,dirMode:fs.statSync(p.dirname(file)).mode&511,key:env.CURSOR_API_KEY}));`;
    const requestPath = `${root}/request.json`;
    await writeFile(requestPath, JSON.stringify({ version: 1, executionId: "agent-1", command: [process.execPath, "-e", probe], cwd: root,
      env: { HOME: home, ...transferred.env }, files: transferred.privateFiles.map((file) => ({ path: file.path, content: Buffer.from(file.content).toString("base64") })),
    }));
    const { stdout } = await promisify(execFile)(process.execPath, [path.resolve("docker/ax-execute.mjs"), requestPath, directory]);
    expect(JSON.parse(stdout)).toEqual({ content: "private-auth", mode: 0o600, dirMode: 0o700,
      ...(agent === "cursor" ? { key: "private-auth" } : {}),
    });
  });

  it("uses the selected server directory under enforce and never falls back for proxy credentials", async () => {
    await put("auth.json", "global-auth");
    await put("selected/auth.json", "selected-auth");
    const scoped = { ...input(), agent: "codex" as const, config: { ...config() },
      injection: { credentialId: "selected", agent: "codex" as const, method: "oauth" as const, hostDir: "/host/selected", serverDir: `${root}/selected` },
    };
    const transferred = await prepareAxCredentialFiles(scoped);
    expect(transferred.privateFiles[0]?.content.toString()).toBe("selected-auth");
    await expect(prepareAxCredentialFiles({ ...scoped, injection: undefined })).rejects.toThrow("未解析到可用凭证");
    await expect(prepareAxCredentialFiles({ ...scoped, injection: { ...scoped.injection, serverDir: undefined } })).rejects.toThrow("server-readable");
    await expect(prepareAxCredentialFiles({ ...scoped, injection: { ...scoped.injection, agent: "claude" } })).rejects.toThrow("does not match");
    const proxy = { ...scoped, actualProvider: "copilot", injection: { credentialId: "proxy", agent: "codex" as const, method: "copilot" as const } };
    expect(await prepareAxCredentialFiles(proxy)).toEqual({ env: {}, privateFiles: [] });
    await expect(prepareAxCredentialFiles({ ...proxy, actualProvider: "native" })).rejects.toThrow("路由不匹配");
  });

  it("returns the AX proxy for the execution's own input file and keeps it out of env and private files", async () => {
    await put("auth.json");
    const proxyUrl = "socks5h://proxy-user:p%40ss-7f3a@proxy.internal:10808";
    await put("network/proxy-url", `${proxyUrl}\n`);
    const cfg = { ...config(), runnerBackend: "ax" as const, ax: { address: "ax:8080", guestAddress: "router:80",
      atespace: "test", image: "test", insecure: true, timeoutMs: 1000, socksProxyFile: `${root}/network/proxy-url` } };
    const result = await prepareAxCredentialFiles({ ...input("codex"), config: cfg });
    expect(result.socksProxyUrl).toBe(proxyUrl);
    expect(result.env).not.toHaveProperty("CI_AGENT_AX_SOCKS_PROXY_FILE");
    expect(result.privateFiles.map((file) => file.path)).toEqual([".codex/auth.json"]);

    // The planned request (what the command can read) and the private file list
    // carry the proxy in no form: plain, base64, or URL-encoded.
    const upload = planAxExecution({ atespace: "test", name: "task-1" }, { executionId: "agent-1", workspace: root, cwd: root,
      command: [process.execPath, "-e", "0"], env: result.env, privateFiles: result.privateFiles, socksProxyUrl: result.socksProxyUrl });
    const forms = [proxyUrl, "p%40ss-7f3a", "p@ss-7f3a", "proxy-user",
      Buffer.from(proxyUrl).toString("base64"), Buffer.from(`${proxyUrl}\n`).toString("base64"),
      encodeURIComponent(proxyUrl), encodeURIComponent("p@ss-7f3a")];
    const carriers = [upload.request, JSON.stringify(upload.execution), JSON.stringify(result.env),
      JSON.stringify(result.privateFiles.map((file) => ({ path: file.path, content: Buffer.from(file.content).toString("base64") })))];
    for (const carrier of carriers) for (const form of forms) expect(carrier).not.toContain(form);
    expect(JSON.parse(upload.request)).toMatchObject({ socksProxyFile: AX_SOCKS_PROXY_INPUT,
      socksProxySha256: createHash("sha256").update(proxyUrl).digest("hex") });

    await expect(prepareAxCredentialFiles({ ...input("codex"), config: { ...cfg, ax: { ...cfg.ax, socksProxyFile: `${root}/missing` } } })).rejects.toThrow("proxy private file is missing");
    await put("network/two-lines", "socks5h://a:1\nsocks5h://b:2\n");
    const malformed = prepareAxCredentialFiles({ ...input("codex"), config: { ...cfg, ax: { ...cfg.ax, socksProxyFile: `${root}/network/two-lines` } } });
    const error = await malformed.then(() => undefined, (reason: unknown) => reason);
    expect(String(error)).toContain("malformed");
    expect(String(error)).not.toContain("socks5h://");
    // 2.9 R4a: the proxy follows the AX configuration, not the main backend. Without `ax` (a Docker deployment, no rollout)
    // there is none; with docker as the main backend and the rollout list, an AX task gets it like on an AX main backend.
    const { ax: _ax, ...docker } = cfg;
    expect(await readAxSocksProxyUrl({ ...docker, runnerBackend: "docker" })).toBeUndefined();
    const rollout = await prepareAxCredentialFiles({ ...input("codex"), config: { ...cfg, runnerBackend: "docker", axProjects: ["123"] } });
    expect(rollout).toHaveProperty("socksProxyUrl", proxyUrl);
  });

  it("rejects symlinks, nonregular and oversized auth files, and refuses missing native auth", async () => {
    const selected = input("codex");
    await expect(prepareAxCredentialFiles(selected)).rejects.toThrow("missing");
    await put("elsewhere", "secret");
    await symlink(`${root}/elsewhere`, `${root}/auth.json`);
    await expect(prepareAxCredentialFiles(selected)).rejects.toThrow("safely opened");
    await rm(`${root}/auth.json`);
    await mkdir(`${root}/auth.json`);
    await expect(prepareAxCredentialFiles(selected)).rejects.toThrow("bounded regular file");
    await rm(`${root}/auth.json`, { recursive: true });
    await put("auth.json", "x".repeat(1024 * 1024 + 1));
    await expect(prepareAxCredentialFiles(selected)).rejects.toThrow("bounded regular file");
    await mkdir(`${root}/elsewhere-data`);
    await symlink(`${root}/elsewhere-data`, `${root}/data`);
    await expect(prepareAxCredentialFiles(input("opencode"))).rejects.toThrow("plain directory");
  });
});
