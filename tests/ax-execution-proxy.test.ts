// Sender side of the AX SOCKS proxy contract (A4, docker/ax-execute.mjs): the
// upstream URL travels as its own input file beside request.json, named by
// `socksProxyFile` and bound by `socksProxySha256`, and never inside the
// request (which stays readable to the command). The last case runs the
// planned upload through the real ax-execute to prove both sides agree.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { AX_SOCKS_PROXY_INPUT, planAxExecution, uploadAxExecution, type AxExecutionInput } from "../packages/runner/src/ax/execution.ts";

const task = { atespace: "ci-agent", name: "task-1" };
const proxyUrl = "socks5h://proxy-user:proxy-secret-7f3a@127.0.0.1:10808";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Guest whose WriteFile lands on the local filesystem, in call order. */
function localGuest() {
  const writes: string[] = [];
  const guest = {
    async writeFile(_ref: unknown, target: string, content: string | Buffer) {
      writes.push(target);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, content);
    },
  };
  return { guest: guest as unknown as AxGuestClient, writes };
}

describe("AX execution request: upstream SOCKS proxy input", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await realpath(await mkdtemp(path.join(tmpdir(), "ci-agent-ax-proxy-")));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  const input = (patch: Partial<AxExecutionInput> = {}): AxExecutionInput => ({
    executionId: "attempt-1", workspace, cwd: workspace, command: [process.execPath, "-e", "0"], ...patch,
  });

  it("names the proxy input file and binds its hash, keeping the URL out of the request", () => {
    const upload = planAxExecution(task, input({ socksProxyUrl: proxyUrl, env: { GITLAB_HOST: "gitlab.example" } }));
    const request = JSON.parse(upload.request);
    expect(request).toMatchObject({ socksProxyFile: AX_SOCKS_PROXY_INPUT, socksProxySha256: sha256(proxyUrl) });
    expect(upload.request).not.toContain("proxy-secret-7f3a");
    expect(request.env).not.toHaveProperty("CI_AGENT_AX_SOCKS_PROXY_FILE");
    expect(request.files ?? []).toEqual([]);
    expect(JSON.stringify(upload.execution)).not.toContain("proxy-secret-7f3a");
    expect(upload.socksProxy).toBe(proxyUrl);
  });

  it("omits both proxy fields without a proxy", () => {
    const request = JSON.parse(planAxExecution(task, input()).request);
    expect(request).not.toHaveProperty("socksProxyFile");
    expect(request).not.toHaveProperty("socksProxySha256");
  });

  it("rejects the pre-A4 forms that put the URL into the request", () => {
    expect(() => planAxExecution(task, input({ env: { CI_AGENT_AX_SOCKS_PROXY_FILE: "/workspace/private/network/socks-proxy-url" } })))
      .toThrow("socksProxyUrl");
    expect(() => planAxExecution(task, input({ privateFiles: [{ path: "network/socks-proxy-url", content: proxyUrl }] })))
      .toThrow("socksProxyUrl");
  });

  it("rejects an empty or multi-line proxy URL", () => {
    for (const socksProxyUrl of ["", "  ", "socks5h://a:1\nsocks5h://b:2", "socks5h://a:1\0"]) {
      expect(() => planAxExecution(task, input({ socksProxyUrl }))).toThrow("Invalid AX SOCKS proxy input");
    }
  });

  it("uploads the proxy input beside request.json and before it", async () => {
    const { guest, writes } = localGuest();
    const upload = planAxExecution(task, input({ socksProxyUrl: proxyUrl, prompt: "private prompt" }));
    await uploadAxExecution(guest, upload);
    const inputs = path.dirname(upload.execution.requestPath);
    expect(writes).toEqual([path.join(inputs, AX_SOCKS_PROXY_INPUT), path.join(inputs, "prompt.txt"), upload.execution.requestPath]);
    expect(await readFile(path.join(inputs, AX_SOCKS_PROXY_INPUT), "utf8")).toBe(proxyUrl);
  });

  it("refuses to upload a proxy that differs from the planned hash", async () => {
    const { guest, writes } = localGuest();
    const upload = planAxExecution(task, input({ socksProxyUrl: proxyUrl }));
    await expect(uploadAxExecution(guest, { ...upload, socksProxy: "socks5h://127.0.0.1:1" })).rejects.toThrow("differs");
    await expect(uploadAxExecution(guest, { ...upload, socksProxy: undefined })).rejects.toThrow("differs");
    expect(writes).toEqual([]);
  });

  it("is accepted by docker/ax-execute.mjs, which consumes the input before running the command", async () => {
    const { guest } = localGuest();
    // The command fails unless its proxy is the local loopback bridge, the
    // request carries no pointer to the upstream URL, and no proxy input file
    // is left in any upload directory of this execution.
    const inputsRoot = path.join(workspace, ".ci-agent", "executions", "attempt-1", "inputs");
    const upload = planAxExecution(task, input({
      socksProxyUrl: "socks5h://127.0.0.1:10808", env: { GITLAB_HOST: "gitlab.example" },
      command: [process.execPath, "-e", `const fs=require('node:fs'),p=require('node:path');const u=new URL(process.env.HTTPS_PROXY);
if(process.env.CI_AGENT_AX_SOCKS_PROXY_FILE||u.hostname!=='127.0.0.1')process.exit(9);
const root=${JSON.stringify(inputsRoot)};
if(fs.readdirSync(root).some(d=>fs.existsSync(p.join(root,d,${JSON.stringify(AX_SOCKS_PROXY_INPUT)}))))process.exit(10);
process.stdout.write('ok');`],
    }));
    await uploadAxExecution(guest, upload);
    const proxyInput = path.join(path.dirname(upload.execution.requestPath), AX_SOCKS_PROXY_INPUT);
    expect((await stat(proxyInput)).isFile()).toBe(true);

    const executable = fileURLToPath(new URL("../docker/ax-execute.mjs", import.meta.url));
    const child = spawn(process.execPath, [executable, upload.execution.requestPath, upload.execution.directory, upload.execution.requestHash],
      { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "ok", stderr: "" });
    await expect(stat(proxyInput)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
