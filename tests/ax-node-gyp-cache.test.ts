// The AX native-module cache wrapper (packages/runner/src/ax/node-gyp-cache.ts)
// run through the real durable execution command (docker/ax-execute.mjs).
// Split out of tests/ax-execute.test.ts so that the A3 slice of !145 lands as
// new files only; the harness below is the subset of that file's harness these
// cases need.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAxNodeGypCache } from "../packages/runner/src/ax/node-gyp-cache.ts";

describe("AX native-module cache wrapper", () => {
  const executable = fileURLToPath(new URL("../docker/ax-execute.mjs", import.meta.url));
  let directory: string;
  let requestPath: string;
  const children = new Set<ReturnType<typeof spawn>>();

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "ci-agent-ax-execute-")));
    requestPath = path.join(directory, "request.json");
  });

  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
    }
    await rm(directory, { recursive: true, force: true });
  });

  async function request(code: string, stdinFile?: string) {
    const data = { version: 1, executionId: "task-1-attempt-1", command: [process.execPath, "-e", code], cwd: directory, stdinFile,
      stdinSha256: stdinFile ? createHash("sha256").update("私有 prompt").digest("hex") : undefined,
    };
    await writeFile(requestPath, JSON.stringify(data));
    return data;
  }

  function start(executionDirectory?: string) {
    const child = spawn(process.execPath, [executable, requestPath, ...(executionDirectory ? [executionDirectory] : [])], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => { children.delete(child); resolve({ code, stdout, stderr }); });
    });
    return { child, done, stdout: () => stdout };
  }

  async function cacheRequest(code: string, options: { fail?: boolean; legacy?: boolean; stdin?: boolean; args?: string[] } = {}) {
    const home = path.join(directory, "private"), assets = path.join(directory, "headers"), initializer = path.join(directory, "initializer.cjs");
    if (!options.legacy) await mkdir(assets);
    await writeFile(initializer, `const fs=require("node:fs"); const home=process.argv[3];
      if(!fs.statSync(home).isDirectory()||(fs.statSync(home).mode&63)!==0)process.exit(19);
      ${options.fail ? "process.exit(17);" : 'fs.writeFileSync(home+"/initialized","once");'}`);
    const command = withAxNodeGypCache([process.execPath, "-e", code, ...(options.args ?? [])], home);
    command[2] = command[2]!.replaceAll("/opt/ci-agent/node-gyp-headers", assets).replaceAll("/opt/ci-agent/ax-workspace.mjs", initializer);
    const data = await request(code, options.stdin ? "prompt.txt" : undefined);
    if (options.stdin) await writeFile(path.join(directory, "prompt.txt"), "私有 prompt");
    await writeFile(requestPath, JSON.stringify({ ...data, command, env: { HOME: home,
      npm_config_nodedir: "/custom/headers", npm_config_devdir: "/custom/cache" }, files: [] }));
    return home;
  }

  it("rejects an unowned HOME shape, path traversal and control bytes before any command is planned", () => {
    for (const home of ["/workspace", "/workspace/private/../private", "private", "/workspace/private\n", "/workspace/../private"]) {
      expect(() => withAxNodeGypCache(["node", "agent"], home)).toThrow("Invalid AX native cache directory");
    }
    expect(() => withAxNodeGypCache(["node", "agent"], "/workspace/private", "/cache/../cache")).toThrow("Invalid AX native cache directory");
    expect(() => withAxNodeGypCache([], "/workspace/private")).toThrow("Invalid AX native command");
    expect(() => withAxNodeGypCache(["node", "bad\0argument"], "/workspace/private")).toThrow("Invalid AX native command");
  });

  it("initializes after HOME creation and execs the original argv with untouched input, output and custom headers config", async () => {
    const args = ["quote' $literal `literal`", "second argument"];
    const home = await cacheRequest('let input="";process.stdin.on("data",d=>input+=d);process.stdin.on("end",()=>{process.stdout.write(JSON.stringify({input,args:process.argv.slice(1),headers:process.env.npm_config_nodedir,cache:process.env.npm_config_devdir}));process.stderr.write("native-stderr");process.exitCode=7;});', { stdin: true, args });
    const result = await start().done;
    expect(result.code).toBe(7); expect(result.stderr).toBe("native-stderr");
    expect(JSON.parse(result.stdout)).toEqual({ input: "私有 prompt", args, headers: "/custom/headers", cache: "/custom/cache" });
    expect(await readFile(path.join(home, "initialized"), "utf8")).toBe("once");
  });

  it("never starts the native command after initialization failure", async () => {
    await cacheRequest('require("node:fs").writeFileSync("effects","must-not-run")', { fail: true });
    expect((await start().done).code).toBe(17);
    await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves legacy images without the cache asset on their original execution path", async () => {
    const home = await cacheRequest('process.stdout.write("original")', { legacy: true });
    expect(await start().done).toEqual({ code: 0, stdout: "original", stderr: "" });
    await expect(readFile(path.join(home, "initialized"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("forwards termination to the native process after the cache wrapper exec", async () => {
    await cacheRequest('process.on("SIGTERM",()=>{process.stdout.write("terminated");process.exit(0)});process.stdout.write("ready");setInterval(()=>{},1000);');
    const running = start();
    await vi.waitFor(() => expect(running.stdout()).toContain("ready"), { timeout: 5000 });
    running.child.kill("SIGTERM");
    expect(await running.done).toMatchObject({ code: 143, stdout: "readyterminated" });
  });
});
