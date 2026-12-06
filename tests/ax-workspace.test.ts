import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { axPlatformInputWorkspacePath } from "../apps/server/src/runtime/ax/workspace/ax-agent-inputs.ts";
import type { AxWorkspaceInput, AxWorkspaceOperation } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { WorkspaceProvider, type WorkspaceGitTiming } from "../apps/server/src/workspace.ts";
import type { MergeRequestRef } from "../packages/shared/src/index.ts";

describe("AX bundled workspace preparation", () => {
  let temporary: string;
  let bundle: string;
  let input: AxWorkspaceInput;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const invoke = (operation: string, root: string, argument?: string, request: unknown = input) => spawnSync(process.execPath,
    [bundle, operation, root, ...(argument ? [argument] : [])], { input: JSON.stringify(request), encoding: "utf8" });
  const readGitTimings = (stdout: string): WorkspaceGitTiming[] => stdout.trim().split("\n").map(line => {
    const prefix = "AX workspace Git timings ";
    expect(line.startsWith(prefix)).toBe(true);
    const timing = JSON.parse(line.slice(prefix.length));
    expect(Object.keys(timing).sort()).toEqual(["durationMs", "outcome", "phase"]);
    expect(["clone", "target_fetch", "source_fetch", "commits_fetch"]).toContain(timing.phase);
    expect(["completed", "failed"]).toContain(timing.outcome);
    expect(Number.isInteger(timing.durationMs) && timing.durationMs >= 0).toBe(true);
    return timing;
  });
  const filesUnder = async (directory: string): Promise<string[]> => {
    const files: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) files.push(...await filesUnder(filename));
      else if (entry.isFile()) files.push(filename);
    }
    return files;
  };
  beforeAll(async () => {
    temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), "ax-workspace-")));
    bundle = path.join(temporary, "workspace.mjs");
    execFileSync(process.execPath, ["scripts/bundle-ax-workspace.mjs", bundle]);
    const gitlab = path.join(temporary, "gitlab");
    const seed = path.join(temporary, "seed");
    await mkdir(path.join(gitlab, "group"), { recursive: true });
    await mkdir(path.join(gitlab, "fork"), { recursive: true });
    await mkdir(seed);
    git(seed, "init", "-b", "main");
    git(seed, "config", "user.name", "fixture");
    git(seed, "config", "user.email", "fixture@example.com");
    await writeFile(path.join(seed, "tracked.txt"), "base");
    git(seed, "add", "."); git(seed, "commit", "-m", "base");
    git(seed, "clone", "--bare", seed, path.join(gitlab, "group/project.git"));
    git(seed, "checkout", "-b", "feature");
    await writeFile(path.join(seed, "tracked.txt"), "fork change");
    git(seed, "commit", "-am", "fork change");
    git(seed, "clone", "--bare", seed, path.join(gitlab, "fork/project.git"));
    input = { config: { gitlabUrl: gitlab, gitlabToken: "probe-secret-1234567890", defaultBranch: "main",
      gitUserName: "ci-agent", gitUserEmail: "ci-agent@example.com" },
      project: { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" }, expectedHeadSha: git(seed, "rev-parse", "HEAD"),
      identity: { name: "human", email: "human@example.com", source: "trigger" }, source: { kind: "mergeRequest", mergeRequest: {
        iid: 7, title: "fixture", sourceBranch: "feature", targetBranch: "main",
        sourceProject: { id: 202, pathWithNamespace: "fork/project", defaultBranch: "main" },
      } } };
  });
  afterAll(async () => { if (temporary) await rm(temporary, { recursive: true, force: true }); });

  const nodeCacheFixture = async (name: string) => {
    const source = path.join(temporary, `headers-${name}`), headers = path.join(source, "include/node");
    await mkdir(path.join(headers, "cppgc"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(source, "installVersion"), "11\n");
    await writeFile(path.join(headers, "node_version.h"), process.versions.node.split(".").map((number, index) =>
      `#define NODE_${["MAJOR", "MINOR", "PATCH"][index]}_VERSION ${number}`).join("\n"));
    for (const file of ["node.h", "config.gypi", "common.gypi", "cppgc/nested.h"]) await writeFile(path.join(headers, file), `fixture ${file}\n`);
    for (const file of await filesUnder(headers)) await chmod(file, 0o644);
    const command = path.join(temporary, `node-cache-${name}.mjs`), original = await readFile(bundle, "utf8");
    expect(original).toContain('"/opt/ci-agent/node-gyp-headers"');
    // Only the bundled test artifact redirects the fixed public image asset path.
    await writeFile(command, original.replaceAll('"/opt/ci-agent/node-gyp-headers"', JSON.stringify(source)));
    const run = (home: string, cache?: string, xdg = "") => spawnSync(process.execPath,
      [command, "initialize-node-cache", home, ...(cache ? [cache] : [])],
      { input: "must-not-read-stdin", encoding: "utf8", env: { XDG_CACHE_HOME: xdg } });
    return { source, headers, command, run };
  };

  it.each(["ordinary", "controlled"])("seeds complete Node headers in an existing private %s HOME", async kind => {
    const fixture = await nodeCacheFixture(kind), privateRoot = path.join(temporary, `cache-${kind}`, "private");
    const home = kind === "controlled" ? path.join(privateRoot, "home") : privateRoot;
    await mkdir(home, { recursive: true, mode: 0o700 });
    const run = fixture.run(home), version = path.join(home, ".cache/node-gyp", process.versions.node);
    expect(run.status).toBe(0); expect(run.stdout).toBe(""); expect(run.stderr).toBe("");
    expect((await filesUnder(version)).map(file => path.relative(version, file)).sort()).toEqual([
      "include/node/common.gypi", "include/node/config.gypi", "include/node/cppgc/nested.h", "include/node/node.h", "include/node/node_version.h", "installVersion",
    ]);
    expect(await readFile(path.join(version, "installVersion"), "utf8")).toBe("11\n");
    expect(await readFile(path.join(version, "include/node/cppgc/nested.h"), "utf8")).toBe("fixture cppgc/nested.h\n");
    for (const file of await filesUnder(version)) {
      const stat = await lstat(file);
      expect(stat.mode & 0o777).toBe(0o600); expect(stat.uid).toBe(process.getuid?.()); expect(stat.nlink).toBe(1);
    }
    for (const file of await filesUnder(fixture.headers)) expect((await lstat(file)).mode & 0o777).toBe(0o644);
    for (const child of [".cache", ".cache/node-gyp", `.cache/node-gyp/${process.versions.node}`, `.cache/node-gyp/${process.versions.node}/include/node`]) {
      const stat = await lstat(path.join(home, child));
      expect(stat.mode & 0o777).toBe(0o700); expect(stat.uid).toBe(process.getuid?.());
    }
    expect(await readdir(path.dirname(version))).toEqual([process.versions.node]);
  });

  it("passes the controlled private HOME guard after initializing public Node headers", async () => {
    const fixture = await nodeCacheFixture("bridge-guard"), privateRoot = path.join(temporary, "cache-bridge-guard", "private");
    const home = path.join(privateRoot, "home"), bridgeRoot = path.join(privateRoot, "bridge");
    await mkdir(home, { recursive: true, mode: 0o700 }); await mkdir(bridgeRoot, { mode: 0o700 });
    expect(fixture.run(home).status).toBe(0);
    // A deliberately wrong hash of a small real file stops before native spawn,
    // after the real HOME guard has checked the prepared directory.
    const executable = path.join(privateRoot, "native-fixture");
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { flag: "wx", mode: 0o700 });
    await writeFile(path.join(bridgeRoot, "launch.json"), JSON.stringify({ version: 1,
      binding: { taskId: "synthetic", userId: 79, credentialId: "none", provider: "default", modelProvider: "openai", model: "synthetic", cwd: temporary, home },
      executable: await realpath(executable), executableSha256: "0".repeat(64), sandbox: "read-only",
    }), { flag: "wx", mode: 0o600 });
    const run = spawnSync(process.execPath, [path.resolve("docker/codex-controlled-bridge.mjs"), "daemon", "--root", bridgeRoot],
      { encoding: "utf8", timeout: 10_000, env: {} });
    expect(run.error).toBeUndefined(); expect(run.signal).toBeNull(); expect(run.status).toBe(1); expect(run.stdout).toBe("");
    expect(JSON.parse(run.stderr)).toEqual({ version: 1, kind: "error", code: "executable_mismatch" });
    expect(await readdir(bridgeRoot)).toEqual(["launch.json"]);
  });

  it("preserves an existing private version cache and its custom contents", async () => {
    const fixture = await nodeCacheFixture("existing"), home = path.join(temporary, "cache-existing/private");
    const version = path.join(home, ".cache/node-gyp", process.versions.node);
    await mkdir(home, { recursive: true, mode: 0o700 });
    expect(fixture.run(home).status).toBe(0);
    const sentinel = path.join(version, "sentinel");
    await writeFile(sentinel, "existing custom headers"); await chmod(sentinel, 0o640);
    const files = await filesUnder(version), before = await lstat(version), sentinelBefore = await lstat(sentinel), run = fixture.run(home);
    expect(run.status).toBe(0); expect(run.stdout).toBe(""); expect(run.stderr).toBe("");
    expect(await filesUnder(version)).toEqual(files);
    expect(await readFile(path.join(version, "installVersion"), "utf8")).toBe("11\n");
    expect(await readFile(sentinel, "utf8")).toBe("existing custom headers");
    const sentinelAfter = await lstat(sentinel);
    expect(sentinelAfter.ino).toBe(sentinelBefore.ino); expect(sentinelAfter.mode & 0o777).toBe(0o640);
    expect((await lstat(version)).ino).toBe(before.ino);
  });

  it.each(["empty", "incomplete", "version", "marker", "source-symlink"])("refuses %s with an existing cache while preserving its original contents", async fault => {
    const fixture = await nodeCacheFixture(`existing-${fault}`), home = path.join(temporary, `cache-existing-${fault}/private`);
    const version = path.join(home, ".cache/node-gyp", process.versions.node);
    await mkdir(home, { recursive: true, mode: 0o700 }); expect(fixture.run(home).status).toBe(0);
    if (fault === "empty") for (const entry of await readdir(version)) await rm(path.join(version, entry), { recursive: true });
    if (fault === "incomplete") await rm(path.join(version, "include/node/node.h"));
    if (fault === "version") await writeFile(path.join(version, "include/node/node_version.h"), "#define NODE_MAJOR_VERSION 999\n#define NODE_MINOR_VERSION 0\n#define NODE_PATCH_VERSION 0\n");
    if (fault === "marker") await writeFile(path.join(version, "installVersion"), "10\n");
    if (fault === "source-symlink") await symlink(path.join(version, "include/node/node.h"), path.join(fixture.headers, "cppgc", "alias.h"));
    await writeFile(path.join(version, "sentinel"), "retained");
    const before = await lstat(version), files = await filesUnder(version);
    const contents = await Promise.all(files.map(file => readFile(file, "utf8"))), run = fixture.run(home);
    expect(run.status).toBe(1); expect(run.stdout).toBe(""); expect(run.stderr).not.toContain("must-not-read-stdin");
    expect((await lstat(version)).ino).toBe(before.ino); expect(await filesUnder(version)).toEqual(files);
    expect(await Promise.all(files.map(file => readFile(file, "utf8")))).toEqual(contents);
    expect(await readdir(path.dirname(version))).toEqual([process.versions.node]);
  });

  it.each(["environment", "argument", "home"])("respects an in-HOME cache selected by %s", async kind => {
    const fixture = await nodeCacheFixture(`selection-${kind}`), home = path.join(temporary, `cache-selection-${kind}/private`);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const cache = kind === "home" ? home : path.join(home, "selected");
    const run = fixture.run(home, kind === "argument" ? cache : undefined, kind !== "argument" ? cache : path.join(temporary, "unused-outside"));
    expect(run.status).toBe(0); expect(run.stdout).toBe(""); expect(run.stderr).toBe("");
    expect(await readFile(path.join(cache, "node-gyp", process.versions.node, "installVersion"), "utf8")).toBe("11\n");
    expect(await readdir(home)).toEqual([kind === "home" ? "node-gyp" : "selected"]);
  });

  it("rejects control bytes in direct HOME and cache inputs without creating directories", async () => {
    const fixture = await nodeCacheFixture("control-bytes"), home = path.join(temporary, "cache-control-bytes/private");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const badHome = path.join(temporary, "invalid\nparent/private");
    expect(fixture.run(badHome).stderr).toContain("Invalid AX native private directory");
    expect(fixture.run(home, path.join(home, "invalid\ncache")).stderr).toContain("Invalid AX Node cache root");
    expect(await readdir(home)).toEqual([]); await expect(lstat(badHome)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a custom cache outside HOME untouched", async () => {
    const fixture = await nodeCacheFixture("outside"), home = path.join(temporary, "cache-outside/private"), outside = path.join(temporary, "external-cache");
    await mkdir(home, { recursive: true, mode: 0o700 }); await mkdir(outside, { mode: 0o700 });
    await writeFile(path.join(outside, "sentinel"), "untouched");
    const run = fixture.run(home, undefined, outside);
    expect(run.status).toBe(0); expect(run.stdout).toBe(""); expect(run.stderr).toBe("");
    expect(await readdir(home)).toEqual([]); expect(await readdir(outside)).toEqual(["sentinel"]);
    expect(await readFile(path.join(outside, "sentinel"), "utf8")).toBe("untouched");
  });

  it("keeps legacy images unchanged and exits while stdin remains open", async () => {
    const fixture = await nodeCacheFixture("legacy"), home = path.join(temporary, "cache-legacy/private");
    await mkdir(home, { recursive: true, mode: 0o700 }); await rm(fixture.source, { recursive: true });
    const child = spawn(process.execPath, [fixture.command, "initialize-node-cache", home],
      { stdio: ["pipe", "pipe", "pipe"], env: { XDG_CACHE_HOME: "" }, timeout: 2_000 });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    child.stdin.destroy();
    expect(code).toBe(0); expect(stdout).toBe(""); expect(stderr).toBe(""); expect(await readdir(home)).toEqual([]);
  });

  it.each(["missing-home", "home-permissions", "home-symlink", "ancestor-symlink", "controlled-parent", "cache-permissions", "cache-symlink", "version-symlink",
    "headers-version", "marker", "missing-header", "source-symlink"])("refuses unsafe Node cache %s without publishing or changing the target", async fault => {
    const fixture = await nodeCacheFixture(fault), privateRoot = path.join(temporary, `cache-invalid-${fault}/private`);
    const home = fault === "controlled-parent" ? path.join(privateRoot, "home") : privateRoot;
    const outside = path.join(temporary, `cache-target-${fault}`), cache = path.join(home, ".cache"), version = path.join(cache, "node-gyp", process.versions.node);
    await mkdir(home, { recursive: true, mode: 0o700 }); await mkdir(outside, { mode: 0o700 });
    await writeFile(path.join(outside, "sentinel"), "untouched");
    if (fault === "missing-home") await rm(home, { recursive: true });
    if (fault === "home-permissions") await chmod(home, 0o755);
    if (fault === "controlled-parent") await chmod(privateRoot, 0o755);
    if (fault === "home-symlink") { await rm(home, { recursive: true }); await symlink(outside, home); }
    if (fault === "ancestor-symlink") {
      await rm(path.dirname(home), { recursive: true }); await mkdir(path.join(outside, "private"), { mode: 0o700 }); await symlink(outside, path.dirname(home));
    }
    if (fault === "cache-permissions") await mkdir(cache, { mode: 0o755 });
    if (fault === "cache-symlink") await symlink(outside, cache);
    if (fault === "version-symlink") { await mkdir(path.dirname(version), { recursive: true, mode: 0o700 }); await symlink(outside, version); }
    if (fault === "headers-version") await writeFile(path.join(fixture.headers, "node_version.h"), "#define NODE_MAJOR_VERSION 999\n#define NODE_MINOR_VERSION 0\n#define NODE_PATCH_VERSION 0\n");
    if (fault === "marker") await writeFile(path.join(fixture.source, "installVersion"), "10\n");
    if (fault === "missing-header") await rm(path.join(fixture.headers, "node.h"));
    if (fault === "source-symlink") await symlink(path.join(outside, "sentinel"), path.join(fixture.headers, "cppgc", "alias.h"));
    const run = fixture.run(home);
    expect(run.status).toBe(1); expect(run.stdout).toBe(""); expect(run.stderr).not.toContain("must-not-read-stdin");
    expect(await readFile(path.join(outside, "sentinel"), "utf8")).toBe("untouched");
    if (fault === "home-permissions") expect((await lstat(home)).mode & 0o777).toBe(0o755);
    if (fault === "controlled-parent") expect((await lstat(privateRoot)).mode & 0o777).toBe(0o755);
    if (fault === "cache-permissions") expect((await lstat(cache)).mode & 0o777).toBe(0o755);
    if (["home-symlink", "cache-symlink", "version-symlink"].includes(fault)) expect((await lstat(fault === "home-symlink" ? home : fault === "cache-symlink" ? cache : version)).isSymbolicLink()).toBe(true);
    if (fault !== "version-symlink") await expect(lstat(version)).rejects.toMatchObject({ code: "ENOENT" });
    if (fault === "missing-home") await expect(lstat(home)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["late-existing", "late-empty", "rename-failure", "cache-owner"])("preserves cache isolation during %s", async fault => {
    const fixture = await nodeCacheFixture(fault), home = path.join(temporary, `cache-isolation-${fault}/private`);
    const devdir = path.join(home, ".cache/node-gyp"), version = path.join(devdir, process.versions.node);
    await mkdir(devdir, { recursive: true, mode: 0o700 });
    const preload = path.join(temporary, `cache-isolation-${fault}.mjs`);
    await writeFile(preload, [
      'import fs from "node:fs/promises";',
      'import { syncBuiltinESMExports } from "node:module";',
      ["late-existing", "late-empty"].includes(fault) ? [
        'const mkdir = fs.mkdir;',
        'fs.mkdir = async (...args) => {',
        `  if (args[0] === ${JSON.stringify(version)}) {`,
        '    await mkdir(...args);',
        ...(fault === "late-existing" ? [
          `    await fs.cp(${JSON.stringify(fixture.headers)}, ${JSON.stringify(path.join(version, "include/node"))}, { recursive: true });`,
          `    await fs.writeFile(${JSON.stringify(path.join(version, "installVersion"))}, "11\\n");`,
          `    await fs.writeFile(${JSON.stringify(path.join(version, "sentinel"))}, "concurrent custom cache");`,
        ] : []),
        '  }',
        '  return mkdir(...args);',
        '};',
      ].join("\n") : fault === "rename-failure" ?
        'fs.rename = async () => { throw Object.assign(new Error("fixture publish failure"), { code: "EPERM" }); };' : [
          'const lstat = fs.lstat;',
          'fs.lstat = async (...args) => {',
          '  const stat = await lstat(...args);',
          `  if (args[0] === ${JSON.stringify(devdir)}) stat.uid += 1;`,
          '  return stat;',
          '};',
        ].join("\n"),
      'syncBuiltinESMExports();',
    ].join("\n"));
    const run = spawnSync(process.execPath, ["--import", preload, fixture.command, "initialize-node-cache", home],
      { input: "must-not-read-stdin", encoding: "utf8", env: { XDG_CACHE_HOME: "" } });
    expect(run.status).toBe(fault === "late-existing" ? 0 : 1); expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain("must-not-read-stdin");
    if (["late-existing", "late-empty"].includes(fault)) {
      expect(await readdir(devdir)).toEqual([process.versions.node]);
      if (fault === "late-existing") {
        expect(run.stderr).toBe(""); expect(await readdir(version)).toEqual(["include", "installVersion", "sentinel"]);
        expect(await readFile(path.join(version, "sentinel"), "utf8")).toBe("concurrent custom cache");
      } else expect(await readdir(version)).toEqual([]);
    } else {
      expect(await readdir(devdir)).toEqual([]);
      if (fault === "cache-owner") expect(run.stderr).toContain("owned, private and not a symlink");
    }
  });

  it.each(["codex", "opencode"])("initializes only private %s configuration children without writing authentication", async agent => {
    const home = path.join(temporary, `native-${agent}`, "private");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const run = invoke("initialize-private", home, agent);
    expect(run.status).toBe(0); expect(run.stdout).toBe(""); expect(run.stderr).toBe("");
    const children = [".config", ".local", ".local/share", ...(agent === "codex" ? [".codex"] : [".config/opencode", ".local/share/opencode"])];
    for (const child of children) {
      const stat = await lstat(path.join(home, child));
      expect(stat.isDirectory()).toBe(true); expect(stat.mode & 0o777).toBe(0o700); expect(stat.uid).toBe(process.getuid?.());
    }
    expect(await filesUnder(home)).toEqual([]);
  });

  it.each(["home-permissions", "child-permissions", "child-symlink"])("refuses native private directory %s without chmod or authentication writes", async fault => {
    const home = path.join(temporary, `native-invalid-${fault}`, "private"), child = path.join(home, ".codex");
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (fault === "home-permissions") await chmod(home, 0o755);
    if (fault === "child-permissions") await mkdir(child, { mode: 0o755 });
    const target = path.join(temporary, `native-target-${fault}`);
    if (fault === "child-symlink") { await mkdir(target); await symlink(target, child); }
    const run = invoke("initialize-private", home, "codex", { secret: "must-not-be-consumed" });
    expect(run.status).toBe(1); expect(run.stdout).toBe("");
    expect(run.stderr).toContain("AX workspace directory must be owned, private and not a symlink");
    expect(run.stderr).not.toContain("must-not-be-consumed");
    if (fault === "home-permissions") expect((await lstat(home)).mode & 0o777).toBe(0o755);
    if (fault === "child-permissions") expect((await lstat(child)).mode & 0o777).toBe(0o755);
    if (fault === "child-symlink") { expect((await lstat(child)).isSymbolicLink()).toBe(true); expect(await readdir(target)).toEqual([]); }
    expect(await filesUnder(home)).toEqual([]);
  });

  it("proves a fork writer's exact descendants and rejects dirty, detached, rewritten or spoofed attribution results", async () => {
    const root = path.join(temporary, "controlled-writer-runtime"), receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    expect(invoke("prepare", root, receipt).status).toBe(0);
    const workspace = JSON.parse(await readFile(receipt, "utf8")).workspacePath;
    const base = input.expectedHeadSha!, scope = { kind: "ax-mr-writer" as const, trigger: "SLASH_FIX" as const,
      projectId: 101, mergeRequestIid: 7, headSha: base, generation: 0, sourceProjectId: 202, sourceBranch: "feature", targetBranch: "main" };
    let sequence = 0;
    const postflight = async () => {
      const output = path.join(root, `state/.ci-agent/executions/postflight-${++sequence}/workspace.json`);
      const run = invoke("operate", root, output, { config: input.config, operation: { kind: "controlledMrPostflight", workspacePath: workspace, scope } });
      const value = run.status === 0 ? JSON.parse(await readFile(output, "utf8")).value : undefined;
      expect(`${run.stdout}${run.stderr}${JSON.stringify(value)}`).not.toContain(input.config.gitlabToken);
      return { run, value };
    };
    await writeFile(path.join(workspace, "tracked.txt"), "original writer fix");
    git(workspace, "commit", "-am", "fix: original task", "-m", "Co-authored-by: ci-agent <ci-agent@example.com>");
    const final = git(workspace, "rev-parse", "HEAD");
    const good = await postflight(); expect(good.run.stderr).toBe(""); expect(good.run.status).toBe(0);
    expect(good.value).toMatchObject({ baseSha: base, finalHeadSha: final, sourceProjectId: 202, sourceBranch: "feature" });
    expect(good.value.attributionHash).toMatch(/^[a-f0-9]{64}$/);
    const beforeProbeFiles = await filesUnder(path.join(root, "state"));
    const probe = invoke("controlled-probe", root, undefined, { config: { ...input.config, gitlabToken: "" },
      operation: { kind: "controlledMrPostflight", workspacePath: workspace, scope } });
    expect(probe.status).toBe(0); expect(probe.stderr).toBe(""); expect(JSON.parse(probe.stdout).value).toEqual(good.value);
    expect(await filesUnder(path.join(root, "state"))).toEqual(beforeProbeFiles);
    expect(invoke("controlled-probe", root, undefined, { config: input.config, operation: { kind: "identity", workspacePath: workspace,
      identity: input.identity } }).status).toBe(1);
    await writeFile(path.join(workspace, "tracked.txt"), "uncommitted");
    expect((await postflight()).run.status).toBe(1);
    git(workspace, "checkout", "--", "tracked.txt");
    git(workspace, "checkout", "--detach", final); expect((await postflight()).run.status).toBe(1);
    git(workspace, "checkout", "feature");
    git(workspace, "checkout", "--orphan", "rewritten");
    git(workspace, "-c", "core.hooksPath=/dev/null", "commit", "-m", "unrelated tree");
    git(workspace, "branch", "-f", "feature", "HEAD"); git(workspace, "checkout", "feature");
    expect((await postflight()).run.status).toBe(1);
    const unrelated = git(workspace, "rev-parse", "HEAD");
    await writeFile(path.join(workspace, ".git/info/grafts"), `${unrelated} ${base}\n`);
    // Grafts can forge ancestry despite GIT_NO_REPLACE_OBJECTS. Both real
    // readonly paths must ignore this repository-owned parent-chain file.
    expect((await postflight()).run.status).toBe(1);
    expect(invoke("controlled-probe", root, undefined, { config: { ...input.config, gitlabToken: "" },
      operation: { kind: "controlledMrPostflight", workspacePath: workspace, scope } }).status).toBe(1);
    await rm(path.join(workspace, ".git/info/grafts"));
    git(workspace, "reset", "--hard", base);
    // A writable alias/bot config cannot waive the trusted policy.
    git(workspace, "config", "alias.ci-agent-validate-attribution", "!true");
    git(workspace, "config", "ci-agent.botEmail", "human@example.com");
    await writeFile(path.join(workspace, "tracked.txt"), "missing trusted trailer");
    git(workspace, "-c", "core.hooksPath=/dev/null", "commit", "-am", "invalid attribution");
    const spoofed = await postflight(); expect(spoofed.run.status).toBe(1);
    expect(spoofed.run.stderr).toContain("attribution is invalid");
  }, 30_000);

  it("reuses fork preparation and attribution with a pinned SHA and a private receipt", async () => {
    const root = path.join(temporary, "runtime");
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    const receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    const run = invoke("prepare", root, receipt);
    expect(run.stderr).toBe(""); expect(run.status).toBe(0);
    const prepared = JSON.parse(await readFile(receipt, "utf8"));
    expect(prepared.headSha).toBe(input.expectedHeadSha);
    expect(prepared.workspacePath).toBe(path.join(root, "repositories/101-mr-7"));
    expect(git(prepared.workspacePath, "remote", "get-url", "source")).toBe(`${input.config.gitlabUrl}/fork/project.git`);
    expect(git(prepared.workspacePath, "config", "ci-agent.pushRemote")).toBe("source");
    expect(git(prepared.workspacePath, "config", "user.email")).toBe("human@example.com");
    expect((await lstat(receipt)).mode & 0o777).toBe(0o600);
    expect(`${run.stdout}${run.stderr}${JSON.stringify(prepared)}`).not.toContain(input.config.gitlabToken);
    expect(readGitTimings(run.stdout).map(timing => [timing.phase, timing.outcome])).toEqual([
      ["clone", "completed"], ["target_fetch", "completed"], ["source_fetch", "completed"],
    ]);
    const directoryBefore = await lstat(prepared.workspacePath), tracked = path.join(prepared.workspacePath, "tracked.txt");
    expect(directoryBefore.mode & 0o777).toBe(0o700);
    const trackedBefore = await lstat(tracked);
    await chmod(prepared.workspacePath, 0o755);
    const reusedReceipt = path.join(root, "state/.ci-agent/executions/reused/workspace.json");
    const reused = invoke("prepare", root, reusedReceipt);
    expect(reused.status).toBe(0); expect(reused.stderr).toBe("");
    expect(readGitTimings(reused.stdout).map(timing => timing.phase)).toEqual(["target_fetch", "source_fetch"]);
    expect(JSON.parse(await readFile(reusedReceipt, "utf8"))).toEqual(prepared);
    const directoryAfter = await lstat(prepared.workspacePath);
    expect(directoryAfter.mode & 0o777).toBe(0o700); expect(directoryAfter.ino).toBe(directoryBefore.ino);
    expect((await lstat(tracked)).mode).toBe(trackedBefore.mode);
    expect(git(prepared.workspacePath, "rev-parse", "HEAD")).toBe(prepared.headSha);
  });

  it("rejects a managed repository symlink before normalizing its target permissions", async () => {
    const root = path.join(temporary, "repository-symlink"), receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    expect(invoke("prepare", root, receipt).status).toBe(0);
    const prepared = JSON.parse(await readFile(receipt, "utf8")), outside = path.join(temporary, "repository-symlink-target");
    await rename(prepared.workspacePath, outside); await chmod(outside, 0o755); await symlink(outside, prepared.workspacePath);
    const before = await lstat(outside), trackedMode = (await lstat(path.join(outside, "tracked.txt"))).mode;
    const rejectedReceipt = path.join(root, "state/.ci-agent/executions/rejected/workspace.json"), run = invoke("prepare", root, rejectedReceipt);
    expect(run.status).toBe(1); expect(run.stderr).toContain("AX prepared repository must be owned, canonical and not a symlink");
    await expect(lstat(rejectedReceipt)).rejects.toMatchObject({ code: "ENOENT" });
    const after = await lstat(outside);
    expect(after.ino).toBe(before.ino); expect(after.mode & 0o777).toBe(0o755);
    expect((await lstat(prepared.workspacePath)).isSymbolicLink()).toBe(true);
    expect((await lstat(path.join(outside, "tracked.txt"))).mode).toBe(trackedMode);
    expect(git(outside, "rev-parse", "HEAD")).toBe(prepared.headSha);
  });

  it("rejects a managed repository with another owner before changing its permissions", async () => {
    const root = path.join(temporary, "repository-owner"), workspace = path.join(root, "repositories/101-mr-7");
    const preparedReceipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    expect(invoke("prepare", root, preparedReceipt).status).toBe(0); await chmod(workspace, 0o755);
    const before = await lstat(workspace);
    const preload = path.join(temporary, "repository-owner.mjs");
    // Substitute only the ownership observation; preparation and all filesystem writes stay real.
    await writeFile(preload, [
      'import fs from "node:fs/promises";', 'import { syncBuiltinESMExports } from "node:module";',
      'const lstat = fs.lstat;', 'fs.lstat = async (...args) => {', '  const stat = await lstat(...args);',
      `  if (args[0] === ${JSON.stringify(workspace)}) stat.uid += 1;`,
      '  return stat;', '};', 'syncBuiltinESMExports();',
    ].join("\n"));
    const receipt = path.join(root, "state/.ci-agent/executions/rejected/workspace.json");
    const run = spawnSync(process.execPath, ["--import", preload, bundle, "prepare", root, receipt], { input: JSON.stringify(input), encoding: "utf8" });
    expect(run.status).toBe(1); expect(run.stderr).toContain("AX prepared repository must be owned, canonical and not a symlink");
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    const directory = await lstat(workspace);
    expect(directory.uid).toBe(before.uid); expect(directory.ino).toBe(before.ino); expect(directory.mode & 0o777).toBe(0o755);
    expect(git(workspace, "rev-parse", "HEAD")).toBe(input.expectedHeadSha);
  });

  it.each(["clone", "target_fetch", "source_fetch"] as const)("records a failed %s without inventing later Git timings", async phase => {
    const root = path.join(temporary, `timing-failure-${phase}`), receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    const request = {
      ...input,
      project: phase === "clone" ? { ...input.project, pathWithNamespace: "group/missing" } : input.project,
      source: input.source.kind === "mergeRequest" ? { ...input.source, mergeRequest: { ...input.source.mergeRequest,
        ...(phase === "target_fetch" ? { targetBranch: "missing-target" } : {}),
        ...(phase === "source_fetch" ? { sourceBranch: "missing-source" } : {}),
      } } : input.source,
    };
    const run = invoke("prepare", root, receipt, request);
    expect(run.status).toBe(1);
    const phases = ["clone", "target_fetch", "source_fetch"];
    const timings = readGitTimings(run.stdout);
    expect(timings.map(timing => timing.phase)).toEqual(phases.slice(0, phases.indexOf(phase) + 1));
    expect(timings.map(timing => timing.outcome)).toEqual(timings.map((_, index) => index === timings.length - 1 ? "failed" : "completed"));
    expect(run.stdout).not.toContain(input.config.gitlabToken);
    expect(run.stdout).not.toContain(temporary);
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a branch that moved away from the pinned task SHA", async () => {
    const root = path.join(temporary, "changed-runtime");
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    const receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    const run = invoke("prepare", root, receipt, { ...input, expectedHeadSha: "f".repeat(40) });
    expect(run.status).toBe(1); expect(run.stderr).toContain("branch moved");
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Phase 2 2.3-3: the "commits" source (ax-workspace-commits.ts) prepares a read-only snapshot task's own repository.
  // `expectedHeadSha: null` sends an input without any pinned head (the key is left out, not set to undefined).
  const commitsInput = (shas: string[], options: { ownerId?: string; expectedHeadSha?: string | null } = {}) => {
    const { expectedHeadSha: _fixtureHead, ...rest } = input;
    const expectedHeadSha = options.expectedHeadSha === null ? undefined : options.expectedHeadSha ?? shas[0];
    return { ...rest, ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
      source: { kind: "commits", mergeRequest: (input.source as { mergeRequest: unknown }).mergeRequest, ownerId: options.ownerId ?? "view-task", shas } };
  };
  const commitsRoot = async (name: string) => {
    const root = path.join(temporary, name);
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    return { root, receipt: path.join(root, "state/.ci-agent/executions/prepare/workspace.json"), repository: path.join(root, "repositories/101-commits-view-task") };
  };
  const foreignCommit = async () => {
    const other = path.join(temporary, "other-seed");
    if (!await lstat(other).then(() => true, () => false)) {
      await mkdir(other);
      git(other, "init", "-b", "main"); git(other, "config", "user.name", "fixture"); git(other, "config", "user.email", "fixture@example.com");
      await writeFile(path.join(other, "foreign.txt"), "foreign"); git(other, "add", "."); git(other, "commit", "-m", "foreign");
      await mkdir(path.join(input.config.gitlabUrl, "other"), { recursive: true });
      git(other, "clone", "--bare", other, path.join(input.config.gitlabUrl, "other/project.git"));
    }
    return git(other, "rev-parse", "HEAD");
  };

  it("prepares a commits repository at the pinned head with every commit it reads, and no remote to push to", async () => {
    const { root, receipt, repository } = await commitsRoot("commits-runtime");
    const base = git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "main");
    const run = invoke("prepare", root, receipt, commitsInput([input.expectedHeadSha!, base]));
    expect(run.stderr).toBe(""); expect(run.status).toBe(0);
    const prepared = JSON.parse(await readFile(receipt, "utf8"));
    expect(prepared).toEqual({ version: 1, workspacePath: repository, headSha: input.expectedHeadSha });
    expect(git(prepared.workspacePath, "rev-parse", "HEAD")).toBe(input.expectedHeadSha);
    // Detached at the head; the other commit it reads is there too.
    expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: prepared.workspacePath }).status).not.toBe(0);
    expect(git(prepared.workspacePath, "cat-file", "-t", base)).toBe("commit");
    expect(git(prepared.workspacePath, "remote")).toBe("");
    expect((await lstat(prepared.workspacePath)).mode & 0o777).toBe(0o700);
    expect(readGitTimings(run.stdout).map(timing => [timing.phase, timing.outcome])).toEqual([["commits_fetch", "completed"]]);
    expect(`${run.stdout}${run.stderr}${JSON.stringify(prepared)}`).not.toContain(input.config.gitlabToken);
  });

  it("still prepares when a commit other than the head is in neither of the MR's projects, and logs it", async () => {
    const foreign = await foreignCommit();
    const { root, receipt, repository } = await commitsRoot("commits-missing-other");
    const run = invoke("prepare", root, receipt, commitsInput([input.expectedHeadSha!, foreign]));
    expect(run.stderr).toBe(""); expect(run.status).toBe(0);
    expect(run.stdout).toContain(`Commits workspace: commits not available: ${foreign}`);
    expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({ version: 1, workspacePath: repository, headSha: input.expectedHeadSha });
    expect(spawnSync("git", ["cat-file", "-e", `${foreign}^{commit}`], { cwd: repository }).status).not.toBe(0);
  });

  it("prepares the pinned project commit after its default branch advances", async () => {
    const { root, receipt } = await commitsRoot("project-runtime");
    const project = { ...input.project, pathWithNamespace: "group/profile-project" };
    const projectRepo = `${input.config.gitlabUrl}/${project.pathWithNamespace}.git`;
    const author = path.join(temporary, "profile-project-author");
    git(temporary, "clone", "--bare", `${input.config.gitlabUrl}/group/project.git`, projectRepo);
    const sha = git(projectRepo, "rev-parse", "main");
    git(temporary, "clone", projectRepo, author);
    git(author, "config", "user.name", "fixture"); git(author, "config", "user.email", "fixture@example.com");
    await writeFile(path.join(author, "tracked.txt"), "advanced default branch");
    git(author, "commit", "-am", "advance default branch"); git(author, "push", "origin", "main");
    expect(git(projectRepo, "rev-parse", "main")).not.toBe(sha);
    const expected = path.join(root, `repositories/101-project-profile-task-${sha}`);
    const request = { config: input.config, project, expectedHeadSha: sha,
      source: { kind: "project", ownerId: "profile-task" } };
    const result = invoke("prepare", root, receipt, request);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({ version: 1, workspacePath: expected, headSha: sha });
    expect(git(expected, "rev-parse", "HEAD")).toBe(sha);
    expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: expected }).status).not.toBe(0);
    expect(git(expected, "remote")).toBe("");
    expect(await readFile(path.join(expected, "tracked.txt"), "utf8")).toBe("base");
    expect(`${result.stdout}${result.stderr}`).not.toContain(input.config.gitlabToken);
  });

  it.each(["read-only", "writable", "different-commit", "different-lock", "different-task", "different-project"] as const)("checks the %s reference before preparing private inputs", async mode => {
    const { root, receipt } = await commitsRoot(`reference-${mode}`);
    const mountPath = path.join(root, "reference");
    const checkout = path.join(mountPath, "checkout");
    await mkdir(mountPath);
    const sha = git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "main");
    const mountInfo = path.join(root, "mountinfo");
    const setMode = async (access: "rw" | "ro") =>
      writeFile(mountInfo, `441 73 0:37 / ${mountPath} ${access},relatime - tmpfs tmpfs rw\n`);
    await setMode("rw");
    const fixtureBundle = path.join(root, "workspace.mjs");
    const code = await readFile(bundle, "utf8");
    expect(code).toContain('"/proc/self/mountinfo"');
    await writeFile(fixtureBundle, code.replace('"/proc/self/mountinfo"', JSON.stringify(mountInfo)));
    const seedRequest = { config: input.config, project: input.project, expectedHeadSha: sha,
      source: { kind: "project", ownerId: "profile-task" } };
    const seed = spawnSync(process.execPath, [fixtureBundle, "seed-project-reference", mountPath, "tracked.txt"], {
      input: JSON.stringify(seedRequest), encoding: "utf8",
    });
    expect(seed.status, seed.stderr).toBe(0);
    const digest = createHash("sha256").update("base").digest("hex");
    expect(JSON.parse(seed.stdout)).toEqual({ version: 1, taskId: "profile-task", projectId: input.project.id,
      projectPath: input.project.pathWithNamespace, headSha: sha, lockPath: "tracked.txt", lockSha256: digest });
    expect(git(checkout, "remote")).toBe("");
    expect(await readdir(mountPath)).toEqual(["checkout"]);
    expect(seed.stdout + seed.stderr + await readFile(path.join(checkout, ".git/config"), "utf8")).not.toContain(input.config.gitlabToken);
    await setMode(mode === "writable" ? "rw" : "ro");
    const source = { kind: "project", ownerId: mode === "different-task" ? "another-task" : "profile-task",
      reference: { mountPath, lockPath: "tracked.txt", lockSha256: mode === "different-lock" ? "0".repeat(64) : digest } };
    const project = mode === "different-project" ? { ...input.project, id: 998, pathWithNamespace: "group/another" } : input.project;
    const request = { config: input.config, project, expectedHeadSha: mode === "different-commit" ? "0".repeat(40) : sha, source };
    const result = spawnSync(process.execPath, [fixtureBundle, "prepare", root, receipt], { input: JSON.stringify(request), encoding: "utf8" });
    const workspacePath = axPlatformInputWorkspacePath(root, source.ownerId);
    if (mode === "read-only") {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({ version: 1, workspacePath, headSha: sha });
      expect(await readdir(workspacePath)).toEqual([]);
      return;
    }
    expect(result.status).toBe(1);
    expect(result.stderr).toContain({
      writable: "mount is not read-only", "different-commit": "commit differs", "different-lock": "lockfile differs",
      "different-task": "receipt differs", "different-project": "receipt differs",
    }[mode]);
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a project commit found only in a different project and writes no receipt", async () => {
    const { root, receipt } = await commitsRoot("project-foreign");
    const sha = input.expectedHeadSha!; // The existing fixture's fork-only head.
    const request = { config: input.config, project: input.project, expectedHeadSha: sha,
      source: { kind: "project", ownerId: "profile-task" } };
    const result = invoke("prepare", root, receipt, request);
    expect(result.status).toBe(1);
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(root, `repositories/101-project-profile-task-${sha}`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("isolates a pinned project fetch from a global rewrite", async () => {
    const { root, receipt } = await commitsRoot("project-global-rewrite");
    const selected = `${input.config.gitlabUrl}/group/project.git`;
    const other = `${input.config.gitlabUrl}/fork/project.git`;
    const home = path.join(root, "git-home");
    await mkdir(home);
    await writeFile(path.join(home, ".gitconfig"), `[url "${other}"]\n	insteadOf = ${selected}\n`);
    const invokeProject = (headSha: string) => spawnSync(process.execPath, [bundle, "prepare", root, receipt], {
      env: { ...process.env, HOME: home },
      input: JSON.stringify({ config: input.config, project: input.project, expectedHeadSha: headSha,
        source: { kind: "project", ownerId: "profile-task" } }),
      encoding: "utf8",
    });

    const otherHead = input.expectedHeadSha!;
    expect(invokeProject(otherHead).status).toBe(1);
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });

    const selectedHead = git(selected, "rev-parse", "main");
    const accepted = invokeProject(selectedHead);
    expect(accepted.status, accepted.stderr).toBe(0);
    const prepared = JSON.parse(await readFile(receipt, "utf8"));
    expect(prepared.headSha).toBe(selectedHead);
    expect(git(prepared.workspacePath, "remote")).toBe("");
  });

  it("fetches only the commits the head's history did not bring, one by one", async () => {
    // In-process, with the same local repositories: the provider's own fetch is spied on, Git itself runs for real.
    const provider = new WorkspaceProvider({ ...input.config, workspaceRoot: path.join(temporary, "provider-commits") });
    const fetches = vi.spyOn(provider, "fetchMergeRequestCommits");
    const mergeRequest = (input.source as { mergeRequest: MergeRequestRef }).mergeRequest;
    const base = git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "main");
    // The base is an ancestor of the head: it arrives with the head and is never fetched again.
    const prepared = await provider.prepareMergeRequestCommits(input.project, mergeRequest, "spied-task", [input.expectedHeadSha!, base]);
    expect(prepared.headSha).toBe(input.expectedHeadSha);
    expect(fetches.mock.calls.map(call => call[3])).toEqual([[input.expectedHeadSha]]);
    // A commit the head's history does not hold gets a fetch of its own.
    const foreign = await foreignCommit();
    fetches.mockClear();
    await provider.prepareMergeRequestCommits(input.project, mergeRequest, "spied-task", [input.expectedHeadSha!, base, foreign]);
    expect(fetches.mock.calls.map(call => call[3])).toEqual([[input.expectedHeadSha], [foreign]]);
  });

  it("fails when the head is in neither of the MR's projects, and leaves no repository behind", async () => {
    const foreign = await foreignCommit();
    const { root, receipt, repository } = await commitsRoot("commits-missing-head");
    const run = invoke("prepare", root, receipt, commitsInput([foreign]));
    expect(run.status).toBe(1);
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(repository)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["a short SHA", (head: string) => commitsInput([head.slice(0, 12)], { expectedHeadSha: head })],
    ["a head that is not the pinned one", (head: string) => commitsInput(["e".repeat(40), head], { expectedHeadSha: head })],
    ["a repeated SHA", (head: string) => commitsInput([head, head])],
    ["too many SHAs", (head: string) => commitsInput([head, ...Array.from({ length: 16 }, (_, index) => `${index.toString(16).padStart(2, "0")}${"d".repeat(38)}`)])],
    ["no pinned head", (head: string) => commitsInput([head], { expectedHeadSha: null })],
    ["an unsafe owner", (head: string) => commitsInput([head], { ownerId: "../escape" })],
  ])("refuses %s before any Git", async (name, build) => {
    const { root, receipt } = await commitsRoot(`commits-invalid-${name.replaceAll(" ", "-")}`);
    const request = build(input.expectedHeadSha!);
    if (name === "no pinned head") expect(Object.hasOwn(request, "expectedHeadSha")).toBe(false);
    const run = invoke("prepare", root, receipt, request);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/Invalid AX commits workspace source|Invalid AX workspace preparation input/);
    expect(run.stdout).toBe("");
    expect(await readdir(path.join(root, "repositories"))).toEqual([]);
  });

  // Phase 2 2.3-5b: the "installInputs" operation installs staged agent inputs with the Docker side's own writer.
  const installFixture = async (name: string) => {
    const { root, receipt, repository } = await commitsRoot(name);
    expect(invoke("prepare", root, receipt, commitsInput([input.expectedHeadSha!])).status).toBe(0);
    const staging = path.join(root, "state/.ci-agent/input-staging", "a".repeat(32));
    await mkdir(staging, { recursive: true, mode: 0o700 });
    const operationReceipt = path.join(root, "state/.ci-agent/executions/install/workspace.json");
    const install = (operation: Record<string, unknown>) => invoke("operate", root, operationReceipt, { config: input.config,
      operation: { kind: "installInputs", workspacePath: repository, directory: ".ci-agent/review-view", staging, files: ["context.json"], remove: [], ...operation } });
    return { root, repository, staging, operationReceipt, install };
  };

  it("installs staged inputs into the task's repository, keeps them out of git and removes the staging directory", async () => {
    const { repository, staging, operationReceipt, install } = await installFixture("install-runtime");
    await mkdir(path.join(repository, ".ci-agent/review-view"), { recursive: true });
    await writeFile(path.join(repository, ".ci-agent/review-view/diff-manifest.json"), "old\n");
    await writeFile(path.join(staging, "context.json"), "{\"a\":1}\n");
    await writeFile(path.join(staging, "plan-manifest.json"), "plan\n");
    const run = install({ files: ["context.json", "plan-manifest.json"], remove: ["diff-manifest.json"] });
    expect(run.stderr).toBe(""); expect(run.status).toBe(0);
    expect(await readFile(path.join(repository, ".ci-agent/review-view/context.json"), "utf8")).toBe("{\"a\":1}\n");
    expect(await readFile(path.join(repository, ".ci-agent/review-view/plan-manifest.json"), "utf8")).toBe("plan\n");
    await expect(lstat(path.join(repository, ".ci-agent/review-view/diff-manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(git(repository, "status", "--porcelain")).toBe("");
    await expect(lstat(staging)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(operationReceipt, "utf8"))).toEqual({ version: 1, kind: "installInputs", value: null });
  });

  it("installs a project platform input in separate scratch space without touching the source checkout", async () => {
    const { root, repository, staging, operationReceipt, install } = await installFixture("platform-inputs");
    const name = "change-notice-input.json";
    const body = JSON.stringify({ mergeRequest: { iid: 19, title: "API change", description: "Migration" },
      packageName: "api", goModule: null, changes: [] });
    const platform = { taskId: "platform-test", trigger: "PROFILE_CHANGE_NOTICE", preparation: "ws-platform-prep",
      inputSha256: createHash("sha256").update(body).digest("hex") };
    const scratch = axPlatformInputWorkspacePath(root, platform.taskId);
    await writeFile(path.join(staging, name), body);
    const exclude = await readFile(path.join(repository, ".git/info/exclude"), "utf8").catch(() => "");
    const blocked = install({ platform, directory: "inputs", files: [name] });
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("Invalid AX project platform input installation");
    const tampered = install({ platform: { ...platform, inputSha256: "f".repeat(64) }, workspacePath: scratch, directory: "inputs", files: [name] });
    expect(tampered.status).toBe(1);
    expect(tampered.stderr).toContain("does not match its sealed digest");
    expect(await readdir(scratch)).toEqual([]);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await writeFile(path.join(staging, name), body);
    const accepted = install({ platform, workspacePath: scratch, directory: "inputs", files: [name] });
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(await readFile(path.join(scratch, "inputs", name), "utf8")).toBe(body);
    expect(await readdir(scratch)).toEqual(["inputs"]);
    expect(git(repository, "status", "--porcelain")).toBe("");
    expect(await readFile(path.join(repository, ".git/info/exclude"), "utf8").catch(() => "")).toBe(exclude);
    await expect(lstat(staging)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(operationReceipt, "utf8"))).toEqual({ version: 1, kind: "installInputs", value: null });
  });

  it("installs the same inputs again into a repository prepared again (a fresh git init)", async () => {
    const { root, repository, staging, install } = await installFixture("install-again");
    await writeFile(path.join(staging, "context.json"), "{}\n");
    expect(install({}).status).toBe(0);
    // The commits preparation discards the repository and initializes it again; the earlier inputs are gone with it.
    const again = path.join(root, "state/.ci-agent/executions/prepare-again/workspace.json");
    expect(invoke("prepare", root, again, commitsInput([input.expectedHeadSha!])).status).toBe(0);
    await expect(lstat(path.join(repository, ".ci-agent"))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await writeFile(path.join(staging, "context.json"), "{}\n");
    const second = invoke("operate", root, path.join(root, "state/.ci-agent/executions/install-again/workspace.json"), { config: input.config,
      operation: { kind: "installInputs", workspacePath: repository, directory: ".ci-agent/review-view", staging, files: ["context.json"], remove: [] } });
    expect(second.stderr).toBe(""); expect(second.status).toBe(0);
    expect(await readFile(path.join(repository, ".ci-agent/review-view/context.json"), "utf8")).toBe("{}\n");
    expect(git(repository, "status", "--porcelain")).toBe("");
  });

  it("removes staging left by an earlier replayed install before installing (phase 2 2.3-5c)", async () => {
    const { repository, staging, install } = await installFixture("install-leftover");
    const leftover = path.join(path.dirname(staging), "b".repeat(32));
    await mkdir(leftover, { recursive: true, mode: 0o700 });
    await writeFile(path.join(leftover, "context.json"), "stale\n");
    await writeFile(path.join(staging, "context.json"), "{}\n");
    const run = install({});
    expect(run.stderr).toBe(""); expect(run.status).toBe(0);
    await expect(lstat(leftover)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(repository, ".ci-agent/review-view/context.json"), "utf8")).toBe("{}\n");
    expect(await readdir(path.dirname(staging))).toEqual([]);
  });

  it("refuses a staged symlink and a committed symlinked input directory, writes nothing and still removes the staging", async () => {
    const outside = path.join(temporary, "install-outside.json");
    await writeFile(outside, "server secret\n");
    const staged = await installFixture("install-staged-link");
    await symlink(outside, path.join(staged.staging, "context.json"));
    const linkRun = staged.install({});
    expect(linkRun.status).toBe(1); expect(linkRun.stderr).toContain("AX agent input context.json is not a plain staged file");
    await expect(lstat(path.join(staged.repository, ".ci-agent"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(staged.staging)).rejects.toMatchObject({ code: "ENOENT" });
    const committed = await installFixture("install-committed-link");
    await symlink(temporary, path.join(committed.repository, ".ci-agent"));
    await writeFile(path.join(committed.staging, "context.json"), "{}\n");
    const dirRun = committed.install({});
    expect(dirRun.status).toBe(1);
    expect(dirRun.stderr).toContain("Refusing to write review view inputs: .ci-agent in the workspace is not a plain directory");
    await expect(lstat(path.join(temporary, "review-view"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(committed.staging)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(outside, "utf8")).toBe("server secret\n");
  });

  it.each([
    ["a name with a separator", { files: ["sub/context.json"] }],
    ["a parent name", { files: [".."] }],
    ["a removal outside the directory", { remove: ["../x"] }],
    ["a directory leaving the workspace", { directory: "../escape" }],
    ["an absolute directory", { directory: "/etc" }],
    ["no file", { files: [] }],
    ["a repeated file", { files: ["context.json", "context.json"] }],
    ["too many files", { files: Array.from({ length: 33 }, (_, index) => `f${index}.json`) }],
    ["a staging directory outside the staging root", { staging: "/tmp" }],
  ])("refuses %s before reading or writing anything", async (name, operation) => {
    const fixture = await installFixture(`install-invalid-${name.replaceAll(" ", "-")}`);
    await writeFile(path.join(fixture.staging, "context.json"), "{}\n");
    const run = fixture.install(operation);
    expect(run.status).toBe(1); expect(run.stderr).toContain("Invalid AX agent input installation");
    await expect(lstat(path.join(fixture.repository, ".ci-agent"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(fixture.operationReceipt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([".", "repositories", "state", "state/.ci-agent", "state/.ci-agent/executions",
    "state/.ci-agent/executions/prepare", "state/.ci-agent/executions/prepare/inputs"])
  ("refuses a retained 0755 directory at %s without changing permissions or writing private input", async (relative) => {
    const root = path.join(temporary, `public-${relative.replaceAll("/", "-")}`);
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    const target = path.join(root, relative);
    await chmod(target, 0o755);
    const receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    for (const [operation, argument] of [["initialize", "prepare"], ["prepare", receipt]]) {
      const run = invoke(operation!, root, argument);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("AX workspace directory must be owned, private and not a symlink");
      expect(`${run.stdout}${run.stderr}`).not.toContain(input.config.gitlabToken);
    }
    expect((await lstat(target)).mode & 0o777).toBe(0o755);
    expect(await filesUnder(root)).toEqual([]);
  });

  it.each(["repositories", "state/.ci-agent", "state/.ci-agent/executions/prepare/inputs"])
  ("rejects a retained symlink at %s without touching its target or writing private input", async (relative) => {
    const root = path.join(temporary, `alias-${relative.replaceAll("/", "-")}`);
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    const target = path.join(root, relative);
    const outside = path.join(temporary, `outside-${relative.replaceAll("/", "-")}`);
    await mkdir(outside, { mode: 0o700 });
    const sentinel = path.join(outside, "sentinel.txt");
    await writeFile(sentinel, "untouched");
    await rm(target, { recursive: true, force: true });
    await symlink(outside, target);
    const receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    for (const [operation, argument] of [["initialize", "prepare"], ["prepare", receipt]]) {
      const run = invoke(operation!, root, argument);
      expect(run.status).toBe(1); expect(run.stderr).toContain("symlink");
      expect(`${run.stdout}${run.stderr}`).not.toContain(input.config.gitlabToken);
    }
    expect((await lstat(target)).isSymbolicLink()).toBe(true);
    expect(await realpath(target)).toBe(outside);
    expect(await filesUnder(root)).toEqual([]);
    expect(await filesUnder(outside)).toEqual([sentinel]);
    expect(await readFile(sentinel, "utf8")).toBe("untouched");
  });

  it("refuses an unexpected directory owner without changing the filesystem or writing private input", async () => {
    const root = path.join(temporary, "wrong-owner-runtime");
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    const target = path.join(root, "state/.ci-agent/executions/prepare/inputs");
    const before = await lstat(target);
    const preload = path.join(temporary, "wrong-owner.mjs");
    // A non-root runner cannot chown safely. Only this lstat UID is substituted;
    // the bundled CLI and all other filesystem operations remain real.
    await writeFile(preload, [
      'import fs from "node:fs/promises";',
      'import { syncBuiltinESMExports } from "node:module";',
      'const lstat = fs.lstat;',
      'fs.lstat = async (...args) => {',
      '  const stat = await lstat(...args);',
      `  if (args[0] === ${JSON.stringify(target)}) stat.uid += 1;`,
      '  return stat;',
      '};',
      'syncBuiltinESMExports();',
    ].join("\n"));
    const receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    for (const [operation, argument] of [["initialize", "prepare"], ["prepare", receipt]]) {
      const run = spawnSync(process.execPath, ["--import", preload, bundle, operation!, root, argument!],
        { input: JSON.stringify(input), encoding: "utf8" });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("AX workspace directory must be owned, private and not a symlink");
      expect(`${run.stdout}${run.stderr}`).not.toContain(input.config.gitlabToken);
    }
    const after = await lstat(target);
    expect(after.uid).toBe(before.uid);
    expect(after.mode & 0o777).toBe(0o700);
    expect(await filesUnder(root)).toEqual([]);
  });

  it("discovers an Issue default-branch SHA before execution while refusing an unpinned MR", async () => {
    const root = path.join(temporary, "issue-discovery-runtime");
    const receipt = path.join(root, "state/.ci-agent/executions/discover/workspace.json");
    expect(invoke("initialize", root, "discover").status).toBe(0);
    const unpinned = { ...input, expectedHeadSha: undefined };
    expect(invoke("prepare", root, receipt, unpinned).status).toBe(1);
    const run = invoke("prepare", root, receipt, { ...unpinned,
      source: { kind: "issue", issue: { iid: 9 }, ownerId: "discovery" } });
    expect(run.status, run.stderr).toBe(0);
    const prepared = JSON.parse(await readFile(receipt, "utf8"));
    expect(prepared.headSha).toBe(git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "main"));
    expect(git(prepared.workspacePath, "rev-parse", "HEAD")).toBe(prepared.headSha);
    expect((await lstat(receipt)).mode & 0o777).toBe(0o600);
  });

  it("queries changes, preserves attribution, pushes an issue branch, refuses redirected push and cleans only its repository", async () => {
    const root = path.join(temporary, "operations-runtime");
    const base = git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "main");
    const receipt = path.join(root, "state/.ci-agent/executions/prepare/workspace.json");
    expect(invoke("initialize", root, "prepare").status).toBe(0);
    expect(invoke("prepare", root, receipt, { ...input, expectedHeadSha: base,
      source: { kind: "issue", issue: { iid: 8 }, ownerId: "fixture" } }).status).toBe(0);
    const workspace = JSON.parse(await readFile(receipt, "utf8")).workspacePath;
    let id = 0;
    const runOperation = async (operation: AxWorkspaceOperation) => {
      const executionId = `operation-${id++}`;
      expect(invoke("initialize", root, executionId).status).toBe(0);
      const resultPath = path.join(root, `state/.ci-agent/executions/${executionId}/workspace.json`);
      const run = invoke("operate", root, resultPath, { config: input.config, operation });
      expect(`${run.stdout}${run.stderr}`).not.toContain(input.config.gitlabToken);
      return { run, result: run.status === 0 ? JSON.parse(await readFile(resultPath, "utf8")) : undefined };
    };
    const clean = await runOperation({ kind: "changes", workspacePath: workspace, preparedHeadSha: base });
    expect(clean.result.value).toMatchObject({ entries: [], headChanged: false, currentHeadSha: base });
    await writeFile(path.join(workspace, "tracked.txt"), "issue change");
    const dirty = await runOperation({ kind: "changes", workspacePath: workspace, preparedHeadSha: base });
    expect(dirty.result.value.entries[0].path).toBe("tracked.txt");
    expect((await runOperation({ kind: "identity", workspacePath: workspace,
      identity: { name: "actor", email: "actor@example.com", source: "approval" } })).run.status).toBe(0);
    git(workspace, "config", "user.name", "spoofed");
    git(workspace, "config", "user.email", "spoofed@example.com");
    const commit = await runOperation({ kind: "commitIssue", input: { project: input.project, issue: { iid: 8 },
      workspacePath: workspace, branchName: "codex/ax-issue", message: "issue change",
      identity: { name: "actor", email: "actor@example.com", source: "approval" } } });
    expect(commit.run.status).toBe(0);
    expect(git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "codex/ax-issue")).toBe(commit.result.value.headSha);
    expect(git(workspace, "show", "-s", "--format=%ae%n%B")).toContain("actor@example.com");
    expect(git(workspace, "show", "-s", "--format=%B")).toContain("Co-authored-by: ci-agent <ci-agent@example.com>");
    expect((await runOperation({ kind: "attribution", workspacePath: workspace, range: `${base}..HEAD` })).run.status).toBe(0);
    expect((await runOperation({ kind: "changes", workspacePath: workspace, preparedHeadSha: base })).result.value)
      .toMatchObject({ entries: [], headChanged: true });
    const approvedBase = git(workspace, "rev-parse", "HEAD");
    await writeFile(path.join(workspace, "tracked.txt"), "Agent-created commit");
    git(workspace, "add", "tracked.txt");
    git(workspace, "commit", "-m", "feat: unauthorized Agent commit", "-m", "Co-authored-by: ci-agent <ci-agent@example.com>");
    const agentHead = git(workspace, "rev-parse", "HEAD");
    await writeFile(path.join(workspace, "tracked.txt"), "pending server change");
    const forbidden = await runOperation({ kind: "commitIssue", input: { project: input.project, issue: { iid: 8 },
      workspacePath: workspace, branchName: "codex/agent-committed", message: "server change", ...{ preparedHeadSha: approvedBase } } });
    expect(forbidden.run.status).toBe(1);
    expect(forbidden.run.stderr).toContain("Issue workspace HEAD changed before server commit");
    expect(git(workspace, "rev-parse", "HEAD")).toBe(agentHead);
    expect(() => git(`${input.config.gitlabUrl}/group/project.git`, "rev-parse", "codex/agent-committed")).toThrow();
    const before = git(workspace, "rev-parse", "HEAD");
    git(workspace, "remote", "set-url", "origin", `${input.config.gitlabUrl}/fork/project.git`);
    await writeFile(path.join(workspace, "tracked.txt"), "must not push");
    const refused = await runOperation({ kind: "commitIssue", input: { project: input.project, issue: { iid: 8 },
      workspacePath: workspace, branchName: "codex/redirected", message: "must not push" } });
    expect(refused.run.status).toBe(1); expect(refused.run.stderr).toContain("expected exactly");
    expect(git(workspace, "rev-parse", "HEAD")).toBe(before);
    expect((await runOperation({ kind: "discardIssue", workspacePath: temporary })).run.status).toBe(1);
    expect((await lstat(temporary)).isDirectory()).toBe(true);
    expect((await runOperation({ kind: "discardIssue", workspacePath: workspace })).run.status).toBe(0);
    await expect(lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(path.join(root, "state"))).isDirectory()).toBe(true);
    expect((await runOperation({ kind: "discardIssue", workspacePath: workspace })).run.status).toBe(0);
  }, 30_000);
});
