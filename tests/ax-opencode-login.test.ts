import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../apps/server/src/config.ts";
import { AX_NATIVE_CREDENTIAL_AGENTS, AxOpencodeLogin } from "../apps/server/src/runtime/ax/native-credentials.ts";
import { axNativeCredentialKey } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { credentialFingerprintForDir, credentialFingerprintForFiles } from "../apps/server/src/credential-storage.ts";
import { liveAuthProbeResult, runCredentialAuthProbe } from "../apps/server/src/credential-verify.ts";
import { CODEX_LIVE_AUTH_REFRESHED_MARKER } from "../packages/runner/src/auth.ts";
import type { AgentCredentialRecord } from "../apps/server/src/store.ts";
import type { AxClient, AxTask } from "../packages/runner/src/ax/client.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";

const prismaModule = "../apps/server/node_modules/@prisma/client/index.js";
const { Prisma } = await import(prismaModule);
type PrismaClient = ConstructorParameters<typeof AxOpencodeLogin>[0]["db"];

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(kind = "native-login", agent: "opencode" | "codex" = "opencode") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ax-opencode-login-"))); roots.push(root);
  const source = path.join(root, "cred"); await mkdir(path.join(source, "data"), { recursive: true });
  const name = "ci-agent-login-test";
  const credential: AgentCredentialRecord = { id: "cred", agent, method: "oauth", storageDir: "cred", ownerGitlabUserId: 79,
    ownerUsername: "alice", label: "native", createdAt: "2026-10-04T00:00:00.000Z", updatedAt: "2026-10-04T00:00:00.000Z" };
  const row = { key: axNativeCredentialKey(agent, "cred"), token: "token", taskId: `manual-login:${name}`, attemptId: "manual",
    executionJson: kind === "native-probe" ? { kind, resourceName: name } : null } as any;
  const find = vi.fn(async ({ where }: any) => {
    if (where.taskId && where.taskId !== row.taskId) return [];
    if (where.executionJson?.path && row.executionJson?.resourceName !== where.executionJson.equals) return [];
    if (!where.executionJson?.path && where.executionJson?.equals && !isDeepStrictEqual(row.executionJson, where.executionJson.equals)) return [];
    return [structuredClone(row)];
  });
  const update = vi.fn(async ({ where, data }: any) => {
    const expected = where.executionJson.equals === Prisma.DbNull ? null : where.executionJson.equals;
    if (where.token !== row.token || !isDeepStrictEqual(row.executionJson, expected)) return { count: 0 };
    row.executionJson = data.executionJson === Prisma.DbNull ? null : structuredClone(data.executionJson);
    return { count: 1 };
  });
  const db = { axCredentialReservation: { findMany: find, updateMany: update },
    agentCredential: { findMany: vi.fn(async ({ where }: any) => where.agent === credential.agent ? [credential] : []) } } as unknown as PrismaClient;
  const files = new Map<string, Buffer>();
  let absent = false;
  const client = { ensureTask: vi.fn(async (_launch: AxTask) => ({ status: { phase: "Suspended" } })),
    resumeTask: vi.fn(async () => undefined), waitForReady: vi.fn(async () => undefined),
    deleteTask: vi.fn(async () => { absent = true; }), getTask: vi.fn(async () => absent ? undefined : {}) };
  const nativeStart = vi.fn(async () => ({ processId: "p1", state: "PROCESS_STATE_RUNNING", exitCode: 0 }));
  const nativeFollow = vi.fn(async () => ({ process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } }));
  const initializeStart = vi.fn(async () => ({ processId: "init", state: "PROCESS_STATE_RUNNING", exitCode: 0 }));
  const initializeFollow = vi.fn(async () => ({ process: { processId: "init", state: "PROCESS_STATE_EXITED", exitCode: 0 } }));
  const guest = { writeFile: vi.fn(async (_: any, filename: string, content: string | Buffer) => files.set(filename, Buffer.from(content))),
    startProcess: vi.fn(async (_: any, options: any) => options.command[2] === "initialize" ? initializeStart() : nativeStart()),
    stopProcess: vi.fn(async () => ({ processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 })),
    followProcess: vi.fn(async (_: any, processId: string) => processId === "init" ? initializeFollow() : nativeFollow()),
    writeProcessInput: vi.fn(async () => undefined),
    readFile: async function* (_: any, filename: string) {
      const buffer = files.get(filename); if (!buffer) throw Object.assign(new Error("not found"), { code: 5 }); yield buffer;
    } };
  const store = { getCredential: vi.fn(async () => credential), updateCredential: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete (credential as any)[key]; else (credential as any)[key] = value;
    }
    return credential;
  }) } as any;
  const config = { runnerBackend: "ax", credentialsRoot: root, ax: { atespace: "test", image: "test:image", timeoutMs: 1000 },
    gitlabToken: "must-not-leak" } as AppConfig;
  const adapter = new AxOpencodeLogin({ db, client: client as unknown as AxClient, guest: guest as unknown as AxGuestClient, store, config });
  const options = { containerName: name, agent, runnerImage: "unused",
    command: agent === "codex" ? ["codex", "login", "--device-auth"] : ["opencode", "auth", "login"], labels: {} };
  const sourceAuth = path.join(source, agent === "codex" ? "auth.json" : "data/auth.json");
  const seal = (exitCode = 0, auth?: string) => {
    const state = row.executionJson.checkpoint;
    files.set(`${state.execution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1,
      executionId: state.execution.executionId, requestHash: state.execution.requestHash, exitCode })));
    files.set(`${state.execution.directory}/stdout.log`, Buffer.alloc(0));
    files.set(`${state.execution.directory}/stderr.log`, Buffer.alloc(0));
    if (auth) files.set(`${state.execution.directory}/private/${agent === "codex" ? ".codex/auth.json" : ".local/share/opencode/auth.json"}`, Buffer.from(auth));
  };
  return { root, source, sourceAuth, name, row, client, guest, nativeStart, nativeFollow, initializeStart, initializeFollow,
    store, db, update, credential, config, adapter, options, files, seal };
}

describe("AX opencode credential login", () => {
  it("persists identity before native IO, provides a no-echo PTY and no GitLab credentials, writes only auth after sealed exit", async () => {
    const f = await fixture();
    f.config.ax!.workerOptIn = "business-tasks-only";
    f.client.ensureTask.mockImplementationOnce(async () => {
      expect(f.row.executionJson.checkpoint.phase).toBe("prepared"); return { status: { phase: "Suspended" } };
    });
    await f.adapter.start(f.options);
    expect(f.client.ensureTask.mock.calls[0]?.[0]).not.toHaveProperty("spec.workerOptIn");
    const request = JSON.parse([...f.files.values()][0]!.toString());
    expect(request.command.slice(0, 7)).toEqual(["script", "--quiet", "--return", "--flush", "--echo", "never", "--command"]);
    expect(request.command[7]).toContain("'initialize-private'");
    expect(request.command[7]).toContain("'initialize-node-cache'");
    expect(request.command[7].indexOf("'initialize-private'")).toBeLessThan(request.command[7].indexOf("'initialize-node-cache'"));
    expect(request.command[7].endsWith("&& exec 'opencode' 'auth' 'login'")).toBe(true);
    expect(request.command[8]).toBe("/dev/null");
    expect(JSON.stringify(request)).not.toContain("must-not-leak");
    expect(request.env.XDG_DATA_HOME).toMatch(/private\/\.local\/share$/);
    expect(f.row.executionJson.checkpoint).toMatchObject({ phase: "running", processId: "p1" });
    f.seal(0, '{"test":{"type":"api","key":"synthetic-login-key"}}');
    await f.adapter.confirmStopped(f.name);
    expect(JSON.parse(await readFile(path.join(f.source, "data/auth.json"), "utf8"))).toHaveProperty("test.key", "synthetic-login-key");
    expect(f.row.executionJson).toBeNull();
    expect(f.client.deleteTask).toHaveBeenCalledOnce();
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s retains starting after a lost launch reply and never stops or deletes an unidentified process", async agent => {
    const f = await fixture("native-login", agent); f.nativeStart.mockRejectedValueOnce(new Error("lost reply"));
    await expect(f.adapter.start(f.options)).rejects.toThrow("lost reply");
    expect(f.row.executionJson.checkpoint.phase).toBe("starting");
    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow("unconfirmed");
    expect(f.client.deleteTask).not.toHaveBeenCalled();
    await expect(f.adapter.start(f.options)).rejects.toThrow("saved execution");
    expect(f.nativeStart).toHaveBeenCalledOnce();
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s requires both Guest and durable exit; retains ownership when remote stop or deletion fails", async agent => {
    const f = await fixture("native-login", agent); await f.adapter.start(f.options);
    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow("durable exit");
    expect(f.client.deleteTask).not.toHaveBeenCalled();
    f.seal(); f.client.deleteTask.mockRejectedValueOnce(new Error("delete failed"));
    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow("delete failed");
    expect(f.row.executionJson.checkpoint.phase).toBe("exited");
    await f.adapter.confirmStopped(f.name); expect(f.row.executionJson).toBeNull();
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s discards an explicitly abandoned login only after exact sandbox deletion, without reading or writing auth", async agent => {
    const f = await fixture("native-login", agent);
    const original = '{"existing":"synthetic-original"}';
    await writeFile(f.sourceAuth, original);
    await f.adapter.start(f.options);
    const before = structuredClone(f.row.executionJson.checkpoint);
    const authPath = agent === "codex" ? ".codex/auth.json" : ".local/share/opencode/auth.json";
    f.files.set(`${before.execution.directory}/private/${authPath}`, Buffer.from('{"remote":"must-not-write-back"}'));
    f.guest.stopProcess.mockResolvedValueOnce({ processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 137 });
    const reads = vi.spyOn(f.guest, "readFile");
    f.update.mockClear();

    await f.adapter.confirmStopped(f.name, { discardAuth: true });

    expect(f.client.deleteTask.mock.calls).toEqual([[before.execution.task]]);
    expect(f.client.getTask.mock.calls).toEqual([[before.execution.task]]);
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
    expect(await readFile(f.sourceAuth, "utf8")).toBe(original);
    expect(before.phase).toBe("running");
    expect(f.update).toHaveBeenCalledOnce();
    expect(f.update.mock.calls[0]![0].data.executionJson).toBe(Prisma.DbNull);
    expect(f.row.executionJson).toBeNull();
  });

  it("keeps a stopped login without a durable result on the default confirmation path", async () => {
    const f = await fixture("native-login", "codex");
    await f.adapter.start(f.options);
    const before = structuredClone(f.row.executionJson);
    f.guest.stopProcess.mockResolvedValueOnce({ processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 137 });
    f.update.mockClear();

    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow("durable exit receipt");

    expect(f.row.executionJson).toEqual(before);
    expect(f.update).not.toHaveBeenCalled();
    expect(f.client.deleteTask).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
  });

  it.each(["reservation", "task", "namespace", "execution"] as const)("refuses discard when the saved login %s identity differs", async changed => {
    const f = await fixture("native-login", "codex");
    await f.adapter.start(f.options);
    if (changed === "reservation") f.row.taskId = "manual-login:another-resource";
    else if (changed === "task") f.row.executionJson.checkpoint.execution.task.name = "business-task";
    else if (changed === "namespace") f.row.executionJson.checkpoint.execution.task.atespace = "another-namespace";
    else f.row.executionJson.checkpoint.execution.executionId = "business-execution";
    const before = structuredClone(f.row.executionJson);
    const reads = vi.spyOn(f.guest, "readFile");
    f.update.mockClear();

    await expect(f.adapter.confirmStopped(f.name, { discardAuth: true })).rejects.toThrow("sandbox identity changed");

    expect(f.row.executionJson).toEqual(before);
    expect(f.client.deleteTask).not.toHaveBeenCalled();
    expect(f.client.getTask).not.toHaveBeenCalled();
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
  });

  it.each(["delete", "present", "lookup", "ownership"] as const)("keeps an abandoned login binding when %s confirmation fails", async failure => {
    const f = await fixture("native-login", "codex");
    await f.adapter.start(f.options);
    const before = structuredClone(f.row.executionJson);
    const reads = vi.spyOn(f.guest, "readFile");
    if (failure === "delete") f.client.deleteTask.mockRejectedValueOnce(new Error("delete failed"));
    else if (failure === "present") f.client.getTask.mockResolvedValueOnce({});
    else if (failure === "lookup") f.client.getTask.mockRejectedValueOnce(new Error("lookup failed"));
    else f.client.getTask.mockImplementationOnce(async () => { f.row.token = "replacement-owner"; return undefined; });

    await expect(f.adapter.confirmStopped(f.name, { discardAuth: true })).rejects.toThrow();

    expect(f.row.executionJson).toEqual(before);
    expect(reads).not.toHaveBeenCalled();
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
    if (failure === "delete") expect(f.client.getTask).not.toHaveBeenCalled();
  });

  it("refuses discard for a native probe without deleting or clearing its child binding", async () => {
    const f = await fixture("native-probe", "codex");
    f.nativeFollow.mockImplementationOnce(async () => {
      f.seal(); return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
    });
    await f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused" }, { onStdout: vi.fn(), onStderr: vi.fn() }, "auth");
    const before = structuredClone(f.row.executionJson);
    const reads = vi.spyOn(f.guest, "readFile");

    await expect(f.adapter.confirmStopped(f.name, { discardAuth: true })).rejects.toThrow("probes cannot discard auth");

    expect(f.row.executionJson).toEqual(before);
    expect(f.client.deleteTask).not.toHaveBeenCalled();
    expect(f.client.getTask).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s does not overwrite a credential changed during login", async agent => {
    const f = await fixture("native-login", agent); await f.adapter.start(f.options);
    await writeFile(f.sourceAuth, '{"external":{}}'); f.seal(0, '{"remote":{}}');
    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow("source changed");
    expect(await readFile(f.sourceAuth, "utf8")).toBe('{"external":{}}');
    expect(f.row.executionJson).not.toBeNull(); expect(f.client.deleteTask).not.toHaveBeenCalled();
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s allows confirmed prelaunch cleanup without launching or reading credentials from Guest", async agent => {
    const f = await fixture("native-login", agent); f.client.waitForReady.mockRejectedValueOnce(new Error("not ready"));
    await expect(f.adapter.start(f.options)).rejects.toMatchObject({ axLoginPrepared: true });
    await f.adapter.confirmStopped(f.name);
    expect(f.guest.startProcess).not.toHaveBeenCalled(); expect(f.row.executionJson).toBeNull();
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s runs the native auth probe in its own reserved sandbox and resets only the exact child binding after cleanup", async agent => {
    const f = await fixture("native-probe", agent);
    f.nativeFollow.mockImplementationOnce(async () => { f.seal(); return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } }; });
    expect(await f.adapter.probe({ taskId: f.name, agent, runnerImage: "unused" }, { onStdout: vi.fn(), onStderr: vi.fn() }, "auth")).toBe(0);
    await f.adapter.confirmStopped(f.name);
    expect(f.row.executionJson).toEqual({ kind: "native-probe", resourceName: f.name });
  });

  it("logs Codex in through the device-auth PTY and writes only private auth with its new fingerprint", async () => {
    const f = await fixture("native-login", "codex");
    await f.adapter.start({ ...f.options, command: ["/usr/local/bin/codex", "login", "--device-auth"] });
    const request = JSON.parse([...f.files.values()][0]!.toString());
    expect(request.command.slice(0, 7)).toEqual(["script", "--quiet", "--return", "--flush", "--echo", "never", "--command"]);
    expect(request.command[7]).toContain("'initialize-private'");
    expect(request.command[7]).toContain("'initialize-node-cache'");
    expect(request.command[7].endsWith("&& exec '/usr/local/bin/codex' 'login' '--device-auth'")).toBe(true);
    expect(request.command[8]).toBe("/dev/null");
    expect(request.env.CODEX_HOME).toBe(`${request.env.HOME}/.codex`);
    expect(request.env.CI_AGENT_RUNNER_AGENT).toBe("codex");
    expect(request.env.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain("must-not-leak");
    expect(f.row.executionJson.agent).toBe("codex");
    f.seal(0, '{"tokens":{"refresh_token":"synthetic-device-login"}}');
    await f.adapter.confirmStopped(f.name);
    expect(JSON.parse(await readFile(f.sourceAuth, "utf8"))).toHaveProperty("tokens.refresh_token", "synthetic-device-login");
    expect(f.store.updateCredential.mock.calls).toEqual([
      ["cred", { verifiedOk: null, verifiedAt: null, verificationCode: null, fingerprint: null }],
      ["cred", { verifiedOk: null, verifiedAt: null, verificationCode: null,
        fingerprint: await credentialFingerprintForDir(f.source, "codex") }],
    ]);
    expect(f.row.executionJson).toBeNull();
    expect(f.client.deleteTask).toHaveBeenCalledOnce();
  });

  it.each([0, 1])("uses Codex login status on an imported credential and persists the actual %s verdict and fingerprint", async exitCode => {
    const f = await fixture("native-probe", "codex");
    await writeFile(f.sourceAuth, "{}");
    f.credential.fingerprint = await credentialFingerprintForDir(f.source, "codex");
    const oldFingerprint = f.credential.fingerprint;
    // Authorized material import happens before verification and keeps the row unchanged.
    const material = '{"tokens":{"refresh_token":"synthetic-import"}}';
    await writeFile(f.sourceAuth, material);
    await mkdir(path.join(f.source, "sessions"));
    await writeFile(path.join(f.source, "sessions/history.jsonl"), "must-not-copy-user-history");
    f.nativeFollow.mockImplementationOnce(async () => {
      f.seal(exitCode, material); return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode }, offsets: { stdout: 0, stderr: 0 } };
    });
    const outcome = await runCredentialAuthProbe({ ...f.credential }, {
      store: f.store,
      fingerprint: async (_dir, agent) => credentialFingerprintForDir(f.source, agent),
      probeCopilot: vi.fn(),
      probeNative: async () => {
        const code = await f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused",
          executables: { codex: "/usr/local/bin/codex" }, env: { CODEX_HOME: "/untrusted-home" } },
          { onStdout: vi.fn(), onStderr: vi.fn() }, "auth");
        await f.adapter.confirmStopped(f.name);
        return { ok: code === 0, code: code === 0 ? "ok" : "exit_nonzero" };
      },
    });
    const request = JSON.parse([...f.files.values()][0]!.toString());
    expect(request.command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(request.command[2].endsWith("&& exec '/usr/local/bin/codex' 'login' 'status'")).toBe(true);
    expect(request.env.CODEX_HOME).toBe(`${request.env.HOME}/.codex`);
    expect(JSON.stringify(request)).not.toContain("/untrusted-home");
    expect(request.files).toEqual([{ path: ".codex/auth.json", content: Buffer.from(material).toString("base64") }]);
    expect(outcome).toMatchObject({ persisted: true, verified: { ok: exitCode === 0, code: exitCode === 0 ? "ok" : "exit_nonzero" } });
    expect(f.credential.fingerprint).toBe(await credentialFingerprintForDir(f.source, "codex"));
    expect(f.credential.fingerprint).not.toBe(oldFingerprint);
    expect(f.row.executionJson).toEqual({ kind: "native-probe", resourceName: f.name });
    expect(f.client.deleteTask).toHaveBeenCalledOnce();
  });

  it("runs the live Codex check and keeps its verdict across the refresh the writeback syncs", async () => {
    const f = await fixture("native-probe", "codex");
    const original = '{"tokens":{"refresh_token":"synthetic-old"}}', rotated = '{"tokens":{"refresh_token":"synthetic-rotated"}}';
    const fingerprint = (content: string) => credentialFingerprintForFiles("codex", new Map([["auth.json", Buffer.from(content)]]));
    await writeFile(f.sourceAuth, original);
    f.credential.fingerprint = fingerprint(original);
    (f.guest.followProcess as ReturnType<typeof vi.fn>).mockImplementation(async (_: any, processId: string, options: any) => {
      if (processId === "init") return f.initializeFollow();
      // Codex refreshed inside the sandbox: only the private copy changed so far.
      options.onOutput("stdout", Buffer.from(`${CODEX_LIVE_AUTH_REFRESHED_MARKER} ${fingerprint(original)} ${fingerprint(rotated)}\n`));
      f.seal(0, rotated);
      return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
    });
    let stdout = "";
    const outcome = await runCredentialAuthProbe({ ...f.credential }, {
      store: f.store,
      fingerprint: async (_dir, agent) => credentialFingerprintForDir(f.source, agent),
      probeCopilot: vi.fn(),
      probeNative: async () => {
        const code = await f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused", live: true,
          executables: { codex: "/usr/local/bin/codex" } }, { onStdout: (line) => { stdout += line; }, onStderr: vi.fn() }, "auth");
        await f.adapter.confirmStopped(f.name);
        return liveAuthProbeResult(code, stdout);
      },
    });
    const request = JSON.parse([...f.files.values()][0]!.toString());
    expect(request.command[2]).toMatch(/&& exec 'node' '-e' '.*account\/rateLimits\/read.*' '\/usr\/local\/bin\/codex'$/s);
    expect(await readFile(f.sourceAuth, "utf8")).toBe(rotated);
    expect(outcome).toMatchObject({ persisted: true, verified: { ok: true, code: "ok" } });
    expect(f.credential).toMatchObject({ verifiedOk: true, verificationCode: "ok", fingerprint: fingerprint(rotated) });
  });

  it.each(["prepared", "running"])("keeps a persisted %s legacy opencode execution's exact directory after the default image upgrade", async phase => {
    const f = await fixture(); await f.adapter.start(f.options);
    delete f.row.executionJson.agent;
    const execution = f.row.executionJson.checkpoint.execution;
    const oldDirectory = `/workspace/.ci-agent/executions/${execution.executionId}`;
    execution.requestPath = execution.requestPath.replace(execution.directory, oldDirectory);
    execution.directory = oldDirectory;
    f.row.executionJson.checkpoint.phase = phase;
    if (phase === "prepared") delete f.row.executionJson.checkpoint.processId;
    f.config.ax!.image = "upgraded:image";
    f.guest.startProcess.mockClear(); f.guest.writeFile.mockClear(); f.client.ensureTask.mockClear();
    await expect(f.adapter.start(f.options)).rejects.toThrow("saved execution");
    if (phase === "running") f.seal(0, '{"legacy":{"type":"api","key":"synthetic-old-login"}}');
    await f.adapter.confirmStopped(f.name);
    if (phase === "running") expect(JSON.parse(await readFile(f.sourceAuth, "utf8"))).toHaveProperty("legacy.key", "synthetic-old-login");
    else {
      await expect(readFile(f.sourceAuth, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(f.guest.stopProcess).not.toHaveBeenCalled();
    }
    expect(f.row.executionJson).toBeNull();
    expect(f.client.ensureTask).not.toHaveBeenCalled();
    expect(f.guest.startProcess).not.toHaveBeenCalled();
    expect(f.guest.writeFile).not.toHaveBeenCalled();
  });

  it("does not bind a Codex request to an opencode reservation", async () => {
    const f = await fixture();
    await expect(f.adapter.start({ ...f.options, agent: "codex", command: ["codex", "login", "--device-auth"] })).rejects.toThrow("credential is unavailable");
    expect(f.row.executionJson).toBeNull();
    expect(f.client.ensureTask).not.toHaveBeenCalled();
    expect(f.guest.startProcess).not.toHaveBeenCalled();
  });

  it.each(["codex", "claude", null])("refuses a changed persisted agent %s without stopping, writing or deleting its sandbox", async changedAgent => {
    const f = await fixture(); await f.adapter.start(f.options); f.seal(0, '{"remote":{}}');
    f.row.executionJson.agent = changedAgent;
    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow(changedAgent === "codex" ? "identity changed" : "support opencode and codex only");
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
    expect(f.client.deleteTask).not.toHaveBeenCalled();
  });

  it("does not reinterpret a Codex reservation as legacy opencode when its agent is missing", async () => {
    const f = await fixture("native-login", "codex"); await f.adapter.start(f.options); delete f.row.executionJson.agent;
    await expect(f.adapter.confirmStopped(f.name)).rejects.toThrow("identity changed");
    expect(f.guest.stopProcess).not.toHaveBeenCalled(); expect(f.client.deleteTask).not.toHaveBeenCalled();
  });

  it("rejects a Codex model catalog before native IO rather than reporting a fake successful catalog", async () => {
    const f = await fixture("native-probe", "codex");
    await expect(f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused" },
      { onStdout: vi.fn(), onStderr: vi.fn() }, "models")).rejects.toThrow("codex has no model catalog command");
    expect(f.row.executionJson).toEqual({ kind: "native-probe", resourceName: f.name });
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.guest.startProcess).not.toHaveBeenCalled();
  });

  it("retains the existing opencode model catalog command and confirmed probe cleanup", async () => {
    const f = await fixture("native-probe");
    f.nativeFollow.mockImplementationOnce(async () => { f.seal(); return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } }; });
    expect(await f.adapter.probe({ taskId: f.name, agent: "opencode", runnerImage: "unused",
      executables: { opencode: "/usr/local/bin/opencode" } }, { onStdout: vi.fn(), onStderr: vi.fn() }, "models")).toBe(0);
    expect(JSON.parse([...f.files.values()][0]!.toString()).command[2].endsWith("&& exec '/usr/local/bin/opencode' 'models' '--verbose'")).toBe(true);
    await f.adapter.confirmStopped(f.name);
    expect(f.row.executionJson).toEqual({ kind: "native-probe", resourceName: f.name });
  });

  it("keeps a missing OpenCode executable a failed catalog probe with normal AX cleanup", async () => {
    const f = await fixture("native-probe");
    f.nativeFollow.mockImplementationOnce(async () => {
      f.seal(127);
      return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 127 }, offsets: { stdout: 0, stderr: 0 } };
    });
    expect(await f.adapter.probe({ taskId: f.name, agent: "opencode", runnerImage: "unused",
      executables: { opencode: "/fixture/missing-opencode" } }, { onStdout: vi.fn(), onStderr: vi.fn() }, "models")).toBe(127);
    expect(JSON.parse([...f.files.values()][0]!.toString()).command[2]).toContain("'/fixture/missing-opencode' 'models' '--verbose'");
    await f.adapter.confirmStopped(f.name);
    expect(f.client.deleteTask).toHaveBeenCalledTimes(1);
    expect(f.row.executionJson).toEqual({ kind: "native-probe", resourceName: f.name });
  });

  it.each(AX_NATIVE_CREDENTIAL_AGENTS)("%s initializes private parents before uploading any native request", async agent => {
    const f = await fixture("native-login", agent);
    f.initializeStart.mockImplementationOnce(async () => {
      expect(f.row.executionJson.checkpoint.phase).toBe("prepared");
      expect(f.guest.writeFile).not.toHaveBeenCalled();
      expect(f.nativeStart).not.toHaveBeenCalled();
      return { processId: "init", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
    });
    await f.adapter.start(f.options);
    expect(f.initializeFollow.mock.invocationCallOrder[0]).toBeLessThan(f.guest.writeFile.mock.invocationCallOrder[0]!);
    expect(f.guest.writeFile.mock.invocationCallOrder[0]).toBeLessThan(f.nativeStart.mock.invocationCallOrder[0]!);
    expect(f.guest.startProcess.mock.calls[0]![1].command).toEqual(["node", "/opt/ci-agent/ax-workspace.mjs", "initialize",
      "/workspace/.ci-agent-runtime", f.row.executionJson.checkpoint.execution.executionId]);
  });

  it.each(["native-login", "native-probe"] as const)("marks a missing socks proxy file as unstarted before any %s checkpoint or remote call", async kind => {
    const f = await fixture(kind, "codex");
    f.config.ax!.socksProxyFile = path.join(f.root, "missing", "socks-proxy-url");
    const before = structuredClone(f.row.executionJson);
    const started = kind === "native-login" ? f.adapter.start(f.options)
      : f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused" }, { onStdout: vi.fn(), onStderr: vi.fn() }, "auth");
    const error = await started.catch((error: unknown) => error) as Error & { axLoginUnstarted?: boolean; axLoginPrepared?: boolean };
    expect(error).toMatchObject({ axLoginUnstarted: true });
    expect(error.axLoginPrepared).toBeUndefined();
    expect(error.message).toContain("AX native login proxy file is unavailable");
    expect(f.row.executionJson).toEqual(before);
    expect(f.update).not.toHaveBeenCalled();
    expect(f.client.ensureTask).not.toHaveBeenCalled();
    expect(f.guest.startProcess).not.toHaveBeenCalled(); expect(f.guest.writeFile).not.toHaveBeenCalled();
  });

  it.each(["native-login", "native-probe"] as const)("passes the %s socks proxy as its own hashed input file, never inside the request", async kind => {
    const f = await fixture(kind, "codex");
    const proxyUrl = "socks5h://proxy-user:p%40ss-7f3a@proxy.internal:10808";
    await mkdir(path.join(f.root, "network"), { recursive: true });
    await writeFile(path.join(f.root, "network", "proxy-url"), `${proxyUrl}\n`);
    f.config.ax!.socksProxyFile = path.join(f.root, "network", "proxy-url");
    if (kind === "native-login") await f.adapter.start(f.options);
    else {
      f.nativeFollow.mockImplementationOnce(async () => { f.seal(); return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } }; });
      await f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused" }, { onStdout: vi.fn(), onStderr: vi.fn() }, "auth");
    }
    const requestKey = [...f.files.keys()].find(key => key.endsWith("/request.json"))!;
    const proxyKey = [...f.files.keys()].find(key => key.endsWith("/socks-proxy-url"))!;
    expect(path.dirname(proxyKey)).toBe(path.dirname(requestKey));
    expect(f.files.get(proxyKey)!.toString()).toBe(proxyUrl);
    const raw = f.files.get(requestKey)!.toString();
    const request = JSON.parse(raw);
    expect(request).toMatchObject({ socksProxyFile: "socks-proxy-url", socksProxySha256: createHash("sha256").update(proxyUrl).digest("hex") });
    expect(request.env).not.toHaveProperty("CI_AGENT_AX_SOCKS_PROXY_FILE");
    expect((request.files ?? []).map((file: { path: string }) => file.path)).not.toContain("network/socks-proxy-url");
    // Request, saved checkpoint and private files carry the proxy in no form.
    const carriers = [raw, JSON.stringify(f.row.executionJson)];
    for (const carrier of carriers) {
      for (const form of [proxyUrl, "p%40ss-7f3a", "p@ss-7f3a", Buffer.from(proxyUrl).toString("base64"),
        Buffer.from(`${proxyUrl}\n`).toString("base64"), encodeURIComponent(proxyUrl)]) expect(carrier).not.toContain(form);
    }
    // ax-execute reads and deletes the input before the command starts; the
    // input stays out of the execution's private directory either way.
    expect(proxyKey).not.toContain("/private/");
  });

  it("keeps a checkpoint write failure out of the unstarted class", async () => {
    const f = await fixture("native-login", "codex");
    f.update.mockResolvedValueOnce({ count: 0 });
    const error = await f.adapter.start(f.options).catch((error: unknown) => error);
    expect(error).toMatchObject({ message: "AX native runtime ownership changed" });
    expect(error).not.toHaveProperty("axLoginUnstarted");
  });

  it.each(["nonzero", "lost reply", "lost follow reply"] as const)("retains prepared and blocks native input and launch after initializer %s", async failure => {
    const f = await fixture("native-login", "codex");
    await writeFile(f.sourceAuth, '{"tokens":{"refresh_token":"synthetic-private-input"}}');
    if (failure === "nonzero") f.initializeFollow.mockResolvedValueOnce({ process: { processId: "init", state: "PROCESS_STATE_EXITED", exitCode: 1 } });
    if (failure === "lost reply") f.initializeStart.mockRejectedValueOnce(new Error("initializer reply lost"));
    if (failure === "lost follow reply") f.initializeFollow.mockRejectedValueOnce(new Error("initializer follow reply lost"));
    await expect(f.adapter.start(f.options)).rejects.toMatchObject({ axLoginPrepared: true });
    expect(f.row.executionJson.checkpoint.phase).toBe("prepared");
    expect(f.guest.writeFile).not.toHaveBeenCalled(); expect(f.nativeStart).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
    await expect(f.adapter.start(f.options)).rejects.toThrow("saved execution");
    expect(f.initializeStart).toHaveBeenCalledOnce();
    await f.adapter.confirmStopped(f.name);
    expect(f.row.executionJson).toBeNull(); expect(f.guest.stopProcess).not.toHaveBeenCalled();
  });

  it("cancels probe initialization before uploading credentials or launching the native CLI", async () => {
    const f = await fixture("native-probe", "codex"), controller = new AbortController();
    await writeFile(f.sourceAuth, '{"tokens":{"refresh_token":"synthetic-private-input"}}');
    f.initializeFollow.mockImplementationOnce(async () => {
      controller.abort(new Error("probe cancelled"));
      return { process: { processId: "init", state: "PROCESS_STATE_EXITED", exitCode: 0 } };
    });
    await expect(f.adapter.probe({ taskId: f.name, agent: "codex", runnerImage: "unused", abortSignal: controller.signal },
      { onStdout: vi.fn(), onStderr: vi.fn() }, "auth")).rejects.toMatchObject({ axLoginPrepared: true });
    expect(f.row.executionJson.checkpoint.phase).toBe("prepared");
    expect(f.guest.writeFile).not.toHaveBeenCalled(); expect(f.nativeStart).not.toHaveBeenCalled();
    expect(f.store.updateCredential).not.toHaveBeenCalled();
  });
  it.each(AX_NATIVE_CREDENTIAL_AGENTS.flatMap(agent => ["native-login", "native-probe"].map(kind => ({ agent, kind }))))(
    "$agent $kind prepares an empty credential with actual private directories", async ({ agent, kind }) => {
      const f = await fixture(kind, agent);
      if (kind === "native-login") await f.adapter.start(f.options);
      else {
        f.nativeFollow.mockImplementationOnce(async () => {
          f.seal(); return { process: { processId: "p1", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
        });
        await f.adapter.probe({ taskId: f.name, agent, runnerImage: "unused" }, { onStdout: vi.fn(), onStderr: vi.fn() }, "auth");
      }
      const request = JSON.parse([...f.files.values()][0]!.toString());
      expect(request.files).toEqual([]);
      const bundle = path.join(f.root, "workspace.mjs"), bin = path.join(f.root, "bin"), workspace = path.join(f.root, "workspace");
      execFileSync(process.execPath, ["scripts/bundle-ax-workspace.mjs", bundle]);
      await mkdir(bin);
      await writeFile(path.join(bin, agent), `#!${process.execPath}\nconst fs=require('node:fs');
        for(const key of ['HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','${agent === "codex" ? "CODEX_HOME" : "OPENCODE_CONFIG_DIR"}']) {
          const stat=fs.lstatSync(process.env[key]);
          if(!stat.isDirectory() || (stat.mode & 0o077)!==0 || stat.uid!==process.getuid()) throw new Error('unsafe native directory');
        }
        console.log('empty-native-home-ready');
        ${agent === "opencode" && kind === "native-probe" ? "console.log('0 credentials');" : ""}\n`, { mode: 0o700 });
      const map = (value: string) => value.replaceAll("/workspace", workspace).replaceAll("/opt/ci-agent/ax-workspace.mjs", bundle);
      request.cwd = map(request.cwd);
      request.env = Object.fromEntries(Object.entries(request.env).map(([key, value]) => [key, map(value as string)]));
      request.env.PATH = `${bin}:${process.env.PATH}`;
      // Exercise the exact shell body on both platforms; the existing PTY tests
      // cover script's GNU arguments, which macOS's script does not implement.
      request.command = kind === "native-login"
        ? ["/bin/sh", "-c", map(request.command[7].replace(/^stty cols 120 rows 30; /, ""))]
        : request.command.map(map);
      delete request.stdinMode;
      const execution = f.row.executionJson.checkpoint.execution;
      const directory = map(execution.directory), requestPath = map(execution.requestPath);
      execFileSync(process.execPath, [bundle, "initialize", path.join(workspace, ".ci-agent-runtime"), execution.executionId]);
      await mkdir(path.dirname(requestPath), { mode: 0o700 });
      const raw = JSON.stringify(request); await writeFile(requestPath, raw, { mode: 0o600 });
      const run = spawnSync(process.execPath, ["docker/ax-execute.mjs", requestPath, directory, createHash("sha256").update(raw).digest("hex")],
        { encoding: "utf8", timeout: 10_000 });
      const emptyOpencodeProbe = agent === "opencode" && kind === "native-probe";
      const expectedExit = emptyOpencodeProbe ? 1 : 0;
      expect(run.stderr).toBe(emptyOpencodeProbe ? "opencode: no credentials saved in auth.json\n" : "");
      expect(run.status).toBe(expectedExit);
      expect(JSON.parse(await readFile(path.join(directory, "result.json"), "utf8")).exitCode).toBe(expectedExit);
      expect(await readFile(path.join(directory, "stdout.log"), "utf8")).toBe(`empty-native-home-ready\n${emptyOpencodeProbe ? "0 credentials\n" : ""}`);
    },
  );
});
