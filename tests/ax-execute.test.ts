import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, writeFile, rm, stat, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("AX durable execution command", () => {
  const executable = fileURLToPath(new URL("../docker/ax-execute.mjs", import.meta.url));
  const browserOwner = fileURLToPath(new URL("../docker/playwright-task-owner.mjs", import.meta.url));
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

  function start(executionDirectory?: string, requestHash?: string) {
    const args = [executable, requestPath, ...(executionDirectory ? [executionDirectory] : []), ...(requestHash ? [requestHash] : [])];
    const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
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

  it("persists both output streams and the real nonzero exit after consuming a private prompt", async () => {
    await request('if(require("node:fs").existsSync("prompt.txt"))process.exit(11);process.stdin.on("data",data=>process.stdout.write(data));process.stderr.write("failure");process.exitCode=7;', "prompt.txt");
    await writeFile(path.join(directory, "prompt.txt"), "私有 prompt");
    const result = await start().done;
    expect(result).toEqual({ code: 7, stdout: "私有 prompt", stderr: "failure" });
    await expect(stat(path.join(directory, "prompt.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(directory, "stdout.log"), "utf8")).toBe(result.stdout);
    expect(await readFile(path.join(directory, "stderr.log"), "utf8")).toBe(result.stderr);
    expect(JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"))).toMatchObject({
      version: 1, executionId: "task-1-attempt-1", exitCode: 7,
    });
    expect((await stat(path.join(directory, "result.json"))).mode & 0o777).toBe(0o600);
  });

  it("rejects an isolated app-server request outside its private AX execution scope before writing inputs", async () => {
    const data = { version: 1, executionId: `session-app-server-${"a".repeat(64)}`,
      command: ["node", "/opt/ci-agent/ax-codex-session-server.mjs", "--isolated-server", "[]"],
      cwd: "/workspace/.ci-agent-runtime/repositories/fixture",
      env: { HOME: path.join(directory, "private"), CI_AGENT_RUNNER_AGENT: "codex" },
      files: [{ path: ".codex/auth.json", content: Buffer.from("{}").toString("base64") }],
    };
    const serialized = JSON.stringify(data);
    const hash = createHash("sha256").update(serialized).digest("hex");
    await writeFile(requestPath, serialized);
    const result = await start(directory, hash).done;
    expect(result).toMatchObject({ code: 75, stdout: "" });
    expect(result.stderr).toContain("Invalid AX isolated Codex app-server request");
    await expect(stat(path.join(directory, "started.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(directory, "private"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("records a failed browser setup before the agent launches", async () => {
    const data = await request("", "prompt.txt");
    const serialized = JSON.stringify({ ...data, executionId: `agent-${"a".repeat(64)}`, playwright: true,
      command: [process.execPath, browserOwner, JSON.stringify({ taskId: "browser-fixture", artifactRoot: directory,
        origins: ["https://fixture.invalid"], proxyUrl: "http://127.0.0.1:1234", createArtifactRoot: true }),
      "--", process.execPath, "-e", 'require("node:fs").writeFileSync("effects", "agent started")'],
    });
    await writeFile(requestPath, serialized);
    await writeFile(path.join(directory, "prompt.txt"), "私有 prompt");
    const hash = createHash("sha256").update(serialized).digest("hex");
    expect(await start(directory, hash).done).toMatchObject({ code: 1 });
    expect(JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"))).toMatchObject({
      exitCode: 1, requestHash: hash, playwrightClosed: true,
    });
    await expect(stat(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reuses a completed result without repeating command side effects or truncating logs", async () => {
    await request('require("node:fs").appendFileSync("effects","once");process.stdout.write("original");');
    expect((await start().done).code).toBe(0);
    const receipt = await readFile(path.join(directory, "result.json"), "utf8");
    await chmod(directory, 0o755);
    const originalDirectory = await stat(directory);
    expect((await start().done).code).toBe(0);
    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(directory)).ino).toBe(originalDirectory.ino);
    expect(await readFile(path.join(directory, "effects"), "utf8")).toBe("once");
    expect(await readFile(path.join(directory, "stdout.log"), "utf8")).toBe("original");
    expect(await readFile(path.join(directory, "result.json"), "utf8")).toBe(receipt);
  });

  it("makes an upload-created execution directory private before starting its command", async () => {
    await chmod(directory, 0o755);
    const original = await stat(directory);
    await request('process.stdout.write(String(require("node:fs").statSync(process.cwd()).mode & 0o777));');
    expect(await start().done).toEqual({ code: 0, stdout: String(0o700), stderr: "" });
    const prepared = await stat(directory);
    expect(prepared.mode & 0o777).toBe(0o700);
    expect(prepared.uid).toBe(original.uid);
    expect(prepared.ino).toBe(original.ino);
    for (const file of ["started.json", "result.json", "stdout.log", "stderr.log"]) {
      expect((await stat(path.join(directory, file))).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects a symlinked execution root without changing its target or creating receipts", async () => {
    await request('require("node:fs").writeFileSync("effects","wrong");');
    await chmod(directory, 0o755);
    const original = await stat(directory);
    const alias = path.join(directory, "alias");
    await symlink(directory, alias, "dir");
    expect(await start(alias).done).toMatchObject({ code: 75, stderr: expect.stringContaining("Invalid AX execution directory") });
    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(directory)).ino).toBe(original.ino);
    for (const file of ["started.json", "result.json", "effects"]) await expect(readFile(path.join(directory, file))).rejects.toMatchObject({ code: "ENOENT" });
  });

  async function codexRequest(code: string, envPatch: Record<string, string> = {}) {
    const data = await request(code);
    const home = path.join(directory, "private");
    const withEnv = { ...data, env: { HOME: home, CODEX_HOME: path.join(home, ".codex"), CI_AGENT_RUNNER_AGENT: "codex", ...envPatch }, files: [] };
    await writeFile(requestPath, JSON.stringify(withEnv));
    return withEnv;
  }

  const rolloutWriter = `const fs=require('node:fs'),p=require('node:path');
const root=p.join(process.env.HOME,'.codex','sessions','2026','10','02');fs.mkdirSync(root,{recursive:true});
function rollout(name,cwd=process.cwd()){fs.writeFileSync(p.join(root,name),JSON.stringify({type:'session_meta',payload:{id:name,cwd}})+'\\n'+JSON.stringify({type:'event_msg',payload:{message:'private-context'}})+'\\n');}`;

  it("publishes bounded Codex rollouts for exactly this workspace before result, without auth or terminal leaks", async () => {
    await codexRequest(`${rolloutWriter}rollout('current.jsonl');rollout('foreign.jsonl','/another/workspace');
fs.writeFileSync(p.join(process.env.CODEX_HOME,'auth.json'),'private-auth-marker');process.exitCode=7;`);
    const result = await start().done;
    expect(result).toEqual({ code: 7, stdout: "", stderr: "" });
    const raw = await readFile(path.join(directory, "session-history.json"), "utf8");
    const manifest = JSON.parse(raw);
    const receipt = JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"));
    expect(manifest).toMatchObject({ version: 1, executionId: receipt.executionId, requestHash: receipt.requestHash,
      cwd: directory, agent: "codex", status: "available" });
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0].path).toBe(".codex/sessions/2026/10/02/current.jsonl");
    const content = Buffer.from(manifest.files[0].content, "base64");
    expect(manifest.files[0].sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(content.toString()).toContain("private-context");
    expect(raw).not.toContain("private-auth-marker");
    expect((await stat(path.join(directory, "session-history.json"))).mode & 0o777).toBe(0o600);
    // Recovery returns the same receipt and manifest, never re-snapshots a home
    // that may subsequently have been refreshed or changed.
    await writeFile(path.join(directory, "private/.codex/sessions/2026/10/02/current.jsonl"), "changed");
    expect((await start().done).code).toBe(7);
    expect(await readFile(path.join(directory, "session-history.json"), "utf8")).toBe(raw);
  });

  it("records an explicit empty history when Codex produced no rollout", async () => {
    await codexRequest("process.exitCode=0;");
    expect((await start().done).code).toBe(0);
    expect(JSON.parse(await readFile(path.join(directory, "session-history.json"), "utf8"))).toMatchObject({ status: "empty", files: [] });
  });

  it("rejects symlinked history directories, files and hard links without disclosing their contents", async () => {
    const variants = [
      `${rolloutWriter}rollout('outside.jsonl');fs.renameSync(root,root+'-outside');fs.symlinkSync(root+'-outside',root,'dir');`,
      `${rolloutWriter}rollout('outside.jsonl');fs.symlinkSync(p.join(root,'outside.jsonl'),p.join(root,'alias.jsonl'));`,
      `${rolloutWriter}rollout('outside.jsonl');fs.linkSync(p.join(root,'outside.jsonl'),p.join(root,'alias.jsonl'));`,
    ];
    for (const code of variants) {
      await codexRequest(code);
      expect(await start().done).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(JSON.parse(await readFile(path.join(directory, "session-history.json"), "utf8"))).toMatchObject({ status: "unavailable", files: [] });
      await rm(path.join(directory, "private"), { recursive: true, force: true });
      for (const file of ["started.json", "result.json", "stdout.log", "stderr.log", "session-history.json"]) await rm(path.join(directory, file));
    }
  });

  it("refuses malformed or oversized rollouts instead of handing off a partial conversation", async () => {
    for (const tail of [
      `rollout('valid.jsonl');fs.writeFileSync(p.join(root,'broken.jsonl'),'not-json');`,
      `rollout('large.jsonl');fs.truncateSync(p.join(root,'large.jsonl'),8*1024*1024+1);`,
      `for(let i=0;i<65;i++)rollout(i+'.jsonl');`,
    ]) {
      await codexRequest(`${rolloutWriter}${tail}process.exitCode=9;`);
      expect(await start().done).toEqual({ code: 9, stdout: "", stderr: "" });
      expect(JSON.parse(await readFile(path.join(directory, "session-history.json"), "utf8"))).toMatchObject({ status: "unavailable", files: [] });
      await rm(path.join(directory, "private"), { recursive: true, force: true });
      for (const file of ["started.json", "result.json", "stdout.log", "stderr.log", "session-history.json"]) await rm(path.join(directory, file));
    }
  });

  it("does not read a foreign Codex home", async () => {
    await codexRequest("process.exitCode=0;", { CODEX_HOME: path.join(directory, "outside") });
    expect((await start().done).code).toBe(0);
    expect(JSON.parse(await readFile(path.join(directory, "session-history.json"), "utf8"))).toMatchObject({ status: "unavailable", files: [] });
  });

  it("bounds aggregate bytes even when all rollouts belong to another workspace", async () => {
    await codexRequest(`${rolloutWriter}for(let i=0;i<5;i++){
rollout(i+'.jsonl','/foreign');fs.truncateSync(p.join(root,i+'.jsonl'),7*1024*1024);
}`);
    expect(await start().done).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(JSON.parse(await readFile(path.join(directory, "session-history.json"), "utf8"))).toMatchObject({ status: "unavailable", files: [] });
  });

  it("limits traversal depth and rejects malformed session metadata", async () => {
    for (const tail of [
      `fs.mkdirSync(p.join(root,...Array(9).fill('deep')),{recursive:true});`,
      `fs.writeFileSync(p.join(root,'wrong.jsonl'),JSON.stringify({type:'event_msg',payload:{cwd:process.cwd()}}));`,
    ]) {
      await codexRequest(`${rolloutWriter}${tail}`);
      expect(await start().done).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(JSON.parse(await readFile(path.join(directory, "session-history.json"), "utf8"))).toMatchObject({ status: "unavailable", files: [] });
      await rm(path.join(directory, "private"), { recursive: true, force: true });
      for (const file of ["started.json", "result.json", "stdout.log", "stderr.log", "session-history.json"]) await rm(path.join(directory, file));
    }
  });

  it("does not publish confirmed completion when private history persistence fails", async () => {
    await codexRequest("process.exitCode=7;");
    await writeFile(path.join(directory, "session-history.json.tmp"), "existing private evidence");
    expect((await start().done).code).toBe(75);
    await expect(readFile(path.join(directory, "result.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(directory, "session-history.json.tmp"), "utf8")).toBe("existing private evidence");
    // The durable start marker prevents a persistence failure replaying writes.
    expect((await start().done).code).toBe(75);
  });

  it("does not export history for another agent", async () => {
    await codexRequest("process.exitCode=0;", { CI_AGENT_RUNNER_AGENT: "opencode" });
    expect((await start().done).code).toBe(0);
    await expect(readFile(path.join(directory, "session-history.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  async function proxyRequest(code: string, url: string, patch: Record<string, unknown> = {}) {
    const data = await request(code);
    await writeFile(path.join(directory, "socks-proxy-url"), `${url}\n`);
    const withProxy = { ...data, env: { GITLAB_HOST: "gitlab.example" }, socksProxyFile: "socks-proxy-url",
      socksProxySha256: createHash("sha256").update(`${url}\n`).digest("hex"), ...patch };
    await writeFile(requestPath, JSON.stringify(withProxy));
    return withProxy;
  }

  it("exposes only a loopback proxy to the child and closes it before publishing process completion", async () => {
    await proxyRequest(`const n=require('node:net');const u=new URL(process.env.HTTPS_PROXY);
if(process.env.CI_AGENT_AX_SOCKS_PROXY_FILE||u.hostname!=='127.0.0.1')process.exit(9);
if(require('node:fs').existsSync(${JSON.stringify(path.join(directory, "socks-proxy-url"))}))process.exit(10);
const s=n.connect(Number(u.port),u.hostname);s.on('connect',()=>{console.log(JSON.stringify({proxy:u.origin,bypass:process.env.NO_PROXY}));s.destroy();});`,
    "socks5h://127.0.0.1:10808");
    const result = await start().done;
    expect(result.code).toBe(0);
    const value = JSON.parse(result.stdout);
    expect(value.bypass).toBe("localhost,127.0.0.1,gitlab.example");
    const url = new URL(value.proxy);
    const check = connect(Number(url.port), url.hostname);
    expect((await once(check, "error"))[0]).toMatchObject({ code: "ECONNREFUSED" });
    // A recovery replay of the completed execution does not need the consumed input.
    expect(await start().done).toMatchObject({ code: 0, stdout: "" });
  });

  // !145 review: with an authenticated upstream SOCKS proxy, the command must not
  // be able to recover the upstream username/password from anything it can reach.
  it("leaves no upstream proxy credential in files, environment or arguments the command can read", async () => {
    const secret = "proxy-secret-7f3a";
    const url = `socks5h://proxy-user:${secret}@127.0.0.1:10808`;
    const needles = [secret, Buffer.from(secret).toString("base64"), Buffer.from(url).toString("base64"),
      Buffer.from(`${url}\n`).toString("base64"), encodeURIComponent(secret)];
    // The command line itself is readable by the child (request.json, /proc), so
    // it only carries the needles reversed and restores them at runtime.
    const reversed = needles.map((needle) => [...needle].reverse().join(""));
    await proxyRequest(`const fs=require('node:fs'),p=require('node:path');const needles=${JSON.stringify(reversed)}.map(n=>[...n].reverse().join(''));
const leaks=[],scanned=[];const check=(where,text)=>{if(needles.some(n=>text.includes(n)))leaks.push(where);};
const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);
if(e.isDirectory())walk(f);else if(e.isFile()){scanned.push(p.relative(${JSON.stringify(directory)},f));check(f,fs.readFileSync(f,'latin1'));}}};
walk(${JSON.stringify(directory)});
check('env',JSON.stringify(process.env));check('argv',JSON.stringify(process.argv));check('execArgv',JSON.stringify(process.execArgv));
for(const f of ['/proc/self/environ','/proc/self/cmdline','/proc/'+process.ppid+'/environ','/proc/'+process.ppid+'/cmdline']){
try{check(f,fs.readFileSync(f,'latin1'));}catch{}}
process.stdout.write(JSON.stringify({leaks,scanned}));`, url);
    const result = await start().done;
    expect(result.code).toBe(0);
    const { leaks, scanned } = JSON.parse(result.stdout);
    // The scan must actually have covered the request and the execution receipts.
    expect(scanned).toEqual(expect.arrayContaining(["request.json", "started.json"]));
    expect(scanned).not.toContain("socks-proxy-url");
    expect(leaks).toEqual([]);
    for (const file of ["request.json", "started.json", "result.json", "stdout.log", "stderr.log"]) {
      const content = await readFile(path.join(directory, file), "latin1");
      for (const needle of needles) expect(content).not.toContain(needle);
    }
  });

  it("rejects malformed, mismatched or embedded proxy input before any execution effects and removes it", async () => {
    const code = 'require("node:fs").writeFileSync("effects","wrong");';
    // [proxy file content, request patch, expected error, input consumed by the attempt]
    const cases: [string, Record<string, unknown>, string, boolean][] = [
      ["invalid-proxy", {}, "Invalid AX SOCKS proxy configuration", true],
      ["socks5h://user:secret@127.0.0.1:10808", { socksProxySha256: "0".repeat(64) }, "does not match", true],
      ["socks5h://127.0.0.1:10808", { socksProxyFile: "../socks-proxy-url" }, "Invalid AX execution request", false],
      ["socks5h://127.0.0.1:10808", { socksProxySha256: undefined }, "Invalid AX execution request", false],
      ["socks5h://user:secret@127.0.0.1:10808", { socksProxyFile: undefined, socksProxySha256: undefined,
        env: { CI_AGENT_AX_SOCKS_PROXY_FILE: path.join(directory, "private/network/socks-proxy-url") },
        files: [{ path: "network/socks-proxy-url", content: Buffer.from("socks5h://user:secret@127.0.0.1:10808").toString("base64") }] },
      "separate private input", false],
    ];
    for (const [url, patch, message, consumed] of cases) {
      await proxyRequest(code, url, patch);
      expect(await start().done).toMatchObject({ code: 75, stderr: expect.stringContaining(message) });
      if (consumed) await expect(stat(path.join(directory, "socks-proxy-url"))).rejects.toMatchObject({ code: "ENOENT" });
      for (const file of ["started.json", "effects", "private"]) {
        await expect(stat(path.join(directory, file))).rejects.toMatchObject({ code: "ENOENT" });
      }
      await rm(path.join(directory, "socks-proxy-url"), { force: true });
    }
  });

  it("does not start a fresh execution whose proxy input was already consumed", async () => {
    await proxyRequest('require("node:fs").writeFileSync("effects","wrong");', "socks5h://127.0.0.1:10808");
    await rm(path.join(directory, "socks-proxy-url"));
    expect(await start().done).toMatchObject({ code: 75, stderr: expect.stringContaining("proxy input is missing") });
    for (const file of ["started.json", "effects"]) await expect(stat(path.join(directory, file))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to replay an execution that has a start marker but no confirmed result", async () => {
    await request('require("node:fs").writeFileSync("effects","should not run");');
    const hash = createHash("sha256").update(await readFile(requestPath)).digest("hex");
    await writeFile(path.join(directory, "started.json"), JSON.stringify({ version: 1, executionId: "task-1-attempt-1", requestHash: hash }));
    await chmod(directory, 0o755);
    const original = await stat(directory);
    expect(await start().done).toMatchObject({ code: 75, stderr: expect.stringContaining("inspect durable state") });
    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(directory)).ino).toBe(original.ino);
    await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a changed request under an existing execution identity", async () => {
    await request('process.stdout.write("first");');
    await start().done;
    await request('require("node:fs").writeFileSync("effects","wrong");');
    expect(await start().done).toMatchObject({ code: 75, stderr: expect.stringContaining("another request") });
    await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("starts command effects at most once when duplicate guest launches race", async () => {
    await request('require("node:fs").appendFileSync("effects","once");setTimeout(()=>{},200);');
    const results = await Promise.all([start().done, start().done]);
    expect(results.map((result) => result.code).sort()).toEqual([0, 75]);
    expect(await readFile(path.join(directory, "effects"), "utf8")).toBe("once");
  });

  it("persists a cancelled result after SIGTERM reaches the execution process group", async () => {
    await request('process.stdout.write("ready");setInterval(()=>{},1000);');
    const running = start();
    await vi.waitFor(() => expect(running.stdout()).toBe("ready"), { timeout: 5000 });
    process.kill(-running.child.pid!, "SIGTERM");
    expect((await running.done).code).toBe(143);
    expect(JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"))).toMatchObject({ exitCode: 143, signal: "SIGTERM" });
    expect((await start().done).code).toBe(143);
  });

  it("preserves evidence and refuses replay after SIGKILL prevented a result receipt", async () => {
    await request('require("node:fs").appendFileSync("effects","once");process.stdout.write("ready");setInterval(()=>{},1000);');
    const running = start();
    await vi.waitFor(() => expect(running.stdout()).toBe("ready"), { timeout: 5000 });
    process.kill(-running.child.pid!, "SIGKILL");
    await running.done;
    expect((await start().done).code).toBe(75);
    expect(await readFile(path.join(directory, "effects"), "utf8")).toBe("once");
  });

  it("does not launch when prompt or log persistence is unavailable", async () => {
    const code = 'require("node:fs").writeFileSync("effects","wrong");';
    await request(code, "missing.txt");
    expect((await start().done).code).toBe(75);
    await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
    await rm(path.join(directory, "started.json"));
    await request(code);
    await writeFile(path.join(directory, "stdout.log"), "retained evidence");
    expect((await start().done).code).toBe(75);
    await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(directory, "stdout.log"), "utf8")).toBe("retained evidence");
  });

  it("rejects private input that no longer matches the request before running command effects", async () => {
    await request('require("node:fs").writeFileSync("effects","wrong");', "prompt.txt");
    await writeFile(path.join(directory, "prompt.txt"), "changed prompt");
    expect(await start().done).toMatchObject({ code: 75, stderr: expect.stringContaining("does not match") });
    await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unsafe private files and environment before creating an execution marker", async () => {
    for (const patch of [
      { files: [{ path: "../auth.json", content: "c2VjcmV0" }] },
      { files: [{ path: "auth.json", content: "??" }] },
      { files: [{ path: "auth.json", content: "" }, { path: "auth.json", content: "" }] },
      { files: [{ path: "script.sh", content: "", executable: "yes" }] },
      { env: { PRIVATE_KEY: "invalid\0value" } },
      { stdinMode: "unknown" },
      { stdinMode: "interactive", stdinFile: "prompt.txt", stdinSha256: "0".repeat(64) },
    ]) {
      const data = await request('require("node:fs").writeFileSync("effects","wrong");');
      await writeFile(requestPath, JSON.stringify({ ...data, ...patch }));
      expect((await start().done).code).toBe(75);
      await expect(readFile(path.join(directory, "started.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(path.join(directory, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});
