import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AxGuestClient, AxProcess } from "../packages/runner/src/ax/guest.ts";
import { AX_INTERACTIVE_HANDOFF } from "../packages/runner/src/ax/execution.ts";
import type { AxSessionCheckpoint } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { createAxSessionTerminal, recoverAxSessionTerminalResize, supportsAxSessionPairedAppServer } from "../apps/server/src/runtime/ax/session/terminal.ts";
import { assertAxSessionTerminalState, assertAxSessionTerminalTransition, type AxSessionTerminalState } from "../apps/server/src/runtime/ax/session/terminal-state.ts";

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const nativePath = "/pnpm/global/5/node_modules/codex/vendor/x86_64-unknown-linux-musl/bin/codex";
const image = `fixture/runner@sha256:${"a".repeat(64)}`;
function fixture() {
  let cp: AxSessionCheckpoint = { backend: "ax", revision: 2, phase: "running", processId: "session-process", offsets: { stdout: 0, stderr: 0 }, sandboxImage: image,
    execution: { task: { name: "session-fixture", atespace: "test" }, executionId: "session-agent", requestHash: "b".repeat(64),
      directory: "/workspace/private/execution", requestPath: "/workspace/private/inputs/nonce/request.json" } };
  const command = ["node", "/opt/ci-agent/ax-execute.mjs", cp.execution.requestPath, cp.execution.directory, cp.execution.requestHash];
  const p: AxProcess = { processId: cp.processId!, state: "PROCESS_STATE_RUNNING", exitCode: 0, pid: 123, command };
  const stat = { dev: "1", ino: "2", rdev: "0", mode: "33261", size: "100", mtimeNs: "10", ctimeNs: "10" };
  const member = (pid: number, ppid: number, executable: string, cwd: string) => ({ pid, ppid: String(ppid), startTicks: String(pid), pgrp: "2", session: "2", ttyNr: "42",
    executable, executableStat: stat, cwd, namespaces: { pid: "pid:[3]", mnt: "mnt:[4]", user: "user:[5]" } });
  const anchor = member(123, 1, "/usr/local/bin/node", "/workspace/private/inputs/nonce"), native = member(125, 124, nativePath, "/workspace/repository");
  const binding = { version: 1 as const, scope: { wrapperPid: 123, command, cwd: "/workspace/repository" }, bootId: "12345678-1234-1234-1234-123456789abc",
    chain: [anchor, member(124, 123, "/usr/bin/script", "/workspace/repository"), native], native,
    tty: { target: "/dev/pts/1", dev: "1", ino: "9", rdev: "42", mode: "8592" } };
  const files = new Map<string, Buffer>(["ax-session-pty.mjs", "ax-execute.mjs"].map(n => [`/opt/ci-agent/${n}`, Buffer.from(`synthetic-${n}`)]));
  files.set("/usr/bin/stty", Buffer.from("synthetic-stty")); files.set("/usr/local/bin/node", Buffer.from("synthetic-node"));
  const m = { version: 1, backend: "ax", platform: "linux", arch: "amd64", sessionPty: { moduleHash: sha(files.get("/opt/ci-agent/ax-session-pty.mjs")!), sttyHash: sha(files.get("/usr/bin/stty")!) },
    executables: { node: { path: "/usr/local/bin/node", sha256: sha(files.get("/usr/local/bin/node")!) }, codex: { path: nativePath, sha256: sha("synthetic-native") } },
    helpers: { executeModuleHash: sha(files.get("/opt/ci-agent/ax-execute.mjs")!) } };
  const manifest = "/opt/ci-agent/codex-controlled-image-pins.json";
  files.set(manifest, Buffer.from(JSON.stringify(m)));
  let resizeExecution: { executionId: string; requestHash: string; directory: string } | undefined;
  let operation = "bind";
  let readback = { cols: 189, rows: 64 };
  const start = vi.fn(async (_ref, request) => {
    operation = request.command[1] === "/opt/ci-agent/ax-execute.mjs" ? "resize" : request.command[2];
    if (request.command[1] === "/opt/ci-agent/ax-execute.mjs") {
      const raw = files.get(request.command[2])!, parsed = JSON.parse(raw.toString());
      resizeExecution = { executionId: parsed.executionId, requestHash: sha(raw), directory: request.command[3] };
    }
    if (operation === "inspect" && JSON.stringify(JSON.parse(request.command[3]).binding) !== JSON.stringify(binding)) throw new Error("native birth changed; refusing rebinding");
    return { processId: "helper", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
  });
  const follow = vi.fn(async (_ref, _id, options) => {
    const output = JSON.stringify({ version: 1, operation, result: operation === "bind" ? binding : readback });
    await options.onOutput?.("stdout", Buffer.from(output), { stdout: output.length, stderr: 0 });
    if (resizeExecution && operation === "resize") {
      files.set(`${resizeExecution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, ...resizeExecution, exitCode: 0 })));
      files.set(`${resizeExecution.directory}/stdout.log`, Buffer.from(output)); files.set(`${resizeExecution.directory}/stderr.log`, Buffer.alloc(0));
    }
    return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: output.length, stderr: 0 } };
  });
  const guest = { getProcess: vi.fn(async () => structuredClone(p)), startProcess: start, followProcess: follow,
    readFile: async function* (_ref: unknown, filename: string) { const b = files.get(filename); if (!b) throw Object.assign(new Error("missing"), { code: 5 }); yield b; },
    writeFile: vi.fn(async (_ref, filename, bytes) => { files.set(filename, Buffer.from(bytes)); }),
  } as unknown as AxGuestClient;
  const saved: AxSessionTerminalState[] = [];
  const save = vi.fn(async (terminal: AxSessionTerminalState) => { saved.push(structuredClone(terminal)); cp = { ...cp, terminalPty: structuredClone(terminal), revision: cp.revision + 1 }; });
  const assertOpen = vi.fn(async () => {}), assertSandbox = vi.fn(async () => {});
  const onPreparationFailure = vi.fn();
  const options = { guest, cwd: "/workspace/repository", checkpoint: () => cp, save, assertOpen, assertSandbox, onPreparationFailure };
  return { service: createAxSessionTerminal(options), options, guest, start, follow, saved, save, assertOpen, assertSandbox, binding, files, manifest, p,
    onPreparationFailure,
    checkpoint: () => cp, setCheckpoint: (value: AxSessionCheckpoint) => { cp = value; }, setReadback: (size: typeof readback) => { readback = size; } };
}

it("requires both pinned native helpers before selecting the paired app-server", async () => {
  const f = fixture();
  const pins = JSON.parse(f.files.get(f.manifest)!.toString());
  const appServer = Buffer.from("synthetic-app-server");
  const relay = Buffer.from("synthetic-relay");
  const signal = new AbortController().signal;
  const select = () => supportsAxSessionPairedAppServer(f.guest, f.checkpoint(), signal);
  const read = vi.spyOn(f.guest, "readFile");
  f.files.set(f.manifest, Buffer.from(JSON.stringify({ ...pins, sessionAppServer: sha(appServer) })));
  await expect(select()).resolves.toBe(false);
  expect(read.mock.calls.map(([, filename]) => filename)).toEqual([f.manifest]);

  f.files.set(f.manifest, Buffer.from(JSON.stringify({ ...pins, sessionAppServer: sha(appServer), sessionExecutorRelay: sha(relay) })));
  f.files.set("/opt/ci-agent/ax-codex-session-server.mjs", appServer);
  f.files.set("/opt/ci-agent/ax-codex-session-relay.mjs", Buffer.from("changed-relay"));
  await expect(select()).rejects.toThrow("executor relay image does not match its pin");
  f.files.set("/opt/ci-agent/ax-codex-session-relay.mjs", relay);
  await expect(select()).resolves.toBe(true);
});

describe("AX Session image-pinned terminal geometry", () => {
  it("waits for the sealed handoff before invoking the first native proof", async () => {
    const f = fixture();
    const handoff = "a".repeat(32);
    const marker = `${f.checkpoint().execution.directory}/private/${AX_INTERACTIVE_HANDOFF}`;
    const original = f.guest.readFile.bind(f.guest);
    let reads = 0;
    vi.spyOn(f.guest, "readFile").mockImplementation(async function* (task, file, signal, deadline) {
      if (file === marker) {
        expect(task).toEqual(f.checkpoint().execution.task);
        expect(f.start).not.toHaveBeenCalled();
        if (++reads === 1) throw Object.assign(new Error("missing"), { code: 5 });
        yield Buffer.from(handoff);
        return;
      }
      yield* original(task, file, signal, deadline);
    });
    const terminal = createAxSessionTerminal({ ...f.options, handoff });
    await expect(terminal.prepare()).resolves.toBe(true);
    expect(reads).toBe(2);
    expect(f.start).toHaveBeenCalledOnce();
  });

  it("refuses an invalid handoff before launching the native proof", async () => {
    const f = fixture();
    const marker = `${f.checkpoint().execution.directory}/private/${AX_INTERACTIVE_HANDOFF}`;
    f.files.set(marker, Buffer.from("b".repeat(32)));
    const terminal = createAxSessionTerminal({ ...f.options, handoff: "a".repeat(32) });
    await expect(terminal.prepare()).rejects.toThrow("terminal handoff is unconfirmed");
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "native-handoff" });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("applies the long stream deadline only to the pinned Node executable", async () => {
    const f = fixture();
    const read = vi.spyOn(f.guest, "readFile");
    await expect(f.service.prepare()).resolves.toBe(true);
    const deadlines = read.mock.calls.map(([, file, , deadline]) => [file, deadline]);
    expect(deadlines).toEqual([
      [f.manifest, undefined],
      ["/opt/ci-agent/ax-session-pty.mjs", undefined],
      ["/usr/bin/stty", undefined],
      ["/opt/ci-agent/ax-execute.mjs", undefined],
      ["/usr/local/bin/node", 60_000],
      [f.manifest, undefined],
    ]);
  });

  it("keeps binding unprepared when the longer Node stream expires", async () => {
    const f = fixture();
    const readFile = f.guest.readFile.bind(f.guest);
    vi.spyOn(f.guest, "readFile").mockImplementation(async function* (task, file, signal, deadline) {
      if (file === "/usr/local/bin/node") {
        yield Buffer.from("partial-node");
        throw Object.assign(new Error("deadline exceeded"), { code: 4 });
      }
      yield* readFile(task, file, signal, deadline);
    });
    await expect(f.service.prepare()).rejects.toMatchObject({ code: 4 });
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "image-pins", grpcCode: 4 });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    await expect(f.service.resize(100, 30, 1)).rejects.toThrow("not bound");
  });

  it("keeps one Node stream for simultaneous attaches when one disconnects", async () => {
    const f = fixture();
    const readFile = f.guest.readFile.bind(f.guest);
    let releaseRead!: () => void;
    const holdRead = new Promise<void>(resolve => { releaseRead = resolve; });
    let started!: (signal: AbortSignal) => void;
    const startedRead = new Promise<AbortSignal>(resolve => { started = resolve; });
    const nodeReads = vi.fn();
    vi.spyOn(f.guest, "readFile").mockImplementation(async function* (task, file, signal, deadline) {
      if (file === "/usr/local/bin/node") {
        nodeReads();
        started(signal!);
        await holdRead;
      }
      yield* readFile(task, file, signal, deadline);
    });
    const first = new AbortController();
    const departed = expect(f.service.prepare(first.signal)).rejects.toMatchObject({ name: "AbortError" });
    const staying = f.service.prepare();
    const streamSignal = await startedRead;
    first.abort();
    expect(streamSignal.aborted).toBe(false);
    releaseRead();
    await departed;
    await expect(staying).resolves.toBe(true);
    expect(nodeReads).toHaveBeenCalledTimes(1);
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it("cancels the abandoned Node read and leaves binding and input unprepared", async () => {
    const f = fixture();
    const readFile = f.guest.readFile.bind(f.guest);
    let started!: () => void;
    const startedRead = new Promise<void>(resolve => { started = resolve; });
    const read = vi.spyOn(f.guest, "readFile").mockImplementation(async function* (task, file, signal, deadline) {
      if (file === "/usr/local/bin/node") {
        await new Promise<void>((_, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
          started();
        });
      }
      yield* readFile(task, file, signal, deadline);
    });
    const only = new AbortController();
    const abandoned = expect(f.service.prepare(only.signal)).rejects.toMatchObject({ name: "AbortError" });
    await startedRead;
    only.abort();
    await abandoned;
    expect(f.start).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    await expect(f.service.resize(100, 30, 1)).rejects.toThrow("not bound");
    read.mockRestore();
    await expect(f.service.prepare()).resolves.toBe(true);
  });

  it("binds public image/birth evidence before capability and saves one-shot intent before exact readback", async () => {
    const f = fixture(); expect(await f.service.prepare()).toBe(true);
    expect(f.saved).toHaveLength(1); expect(f.saved[0]!.binding).toEqual(f.binding);
    f.start.mockImplementationOnce(async (_ref, request) => {
      expect(f.checkpoint().terminalPty?.resize?.phase).toBe("pending");
      // Keep the original transport simulation for the actual durable result.
      const raw = f.files.get(request.command[2])!, parsed = JSON.parse(raw.toString());
      const dir = request.command[3];
      f.files.set(`${dir}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: parsed.executionId, requestHash: sha(raw), exitCode: 0 })));
      const proof = JSON.stringify({ version: 1, operation: "resize", result: { cols: 189, rows: 64 } });
      f.files.set(`${dir}/stdout.log`, Buffer.from(proof)); f.files.set(`${dir}/stderr.log`, Buffer.alloc(0));
      f.follow.mockImplementationOnce(async (_ref, _id, o) => {
        await o.onOutput?.("stdout", Buffer.from(proof), { stdout: proof.length, stderr: 0 });
        return { process: { processId: "resize", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: proof.length, stderr: 0 } };
      });
      return { processId: "resize", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
    });
    const authorize = vi.fn(async () => {});
    expect(await f.service.resize(189, 64, 1, authorize)).toEqual({ cols: 189, rows: 64 });
    expect(f.saved.map(s => s.resize?.phase)).toEqual([undefined, "pending", "confirmed"]);
    expect(authorize).toHaveBeenCalledOnce();
    expect(f.guest.getProcess).toHaveBeenCalledTimes(4);
    expect(f.files.size).toBeGreaterThan(5);
    expect([...f.files.keys()].some(n => /auth|environ|session-history/.test(n))).toBe(false);
  });
  it.each(["legacy-record", "legacy-image"])("keeps %s on the legacy protocol without starting a diagnostic", async kind => {
    const f = fixture();
    if (kind === "legacy-record") { const { sandboxImage: _image, ...cp } = f.checkpoint(); f.setCheckpoint(cp); }
    else f.files.set(f.manifest, Buffer.from(JSON.stringify({ version: 1, backend: "ax" })));
    expect(await f.service.prepare()).toBe(false); expect(f.start).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
  });
  it("retries an initial PTY bind once when a proc entry disappears", async () => {
    const f = fixture();
    const stderr = "ax_session_pty_unconfirmed ENOENT\n";
    f.follow.mockImplementationOnce(async (_ref, _id, options) => {
      await options.onOutput?.("stderr", Buffer.from(stderr), { stdout: 0, stderr: stderr.length });
      return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 75 }, offsets: { stdout: 0, stderr: stderr.length } };
    });
    await expect(f.service.prepare()).resolves.toBe(true);
    expect(f.start.mock.calls.map(([, request]) => request.command[2])).toEqual(["bind", "bind"]);
    expect(f.guest.getProcess).toHaveBeenCalledTimes(3);
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]?.binding).toEqual(f.binding);
  });

  it("permits fixed geometry when the original read-only bind confirms that no controlling TTY exists", async () => {
    const f = fixture();
    f.follow.mockImplementationOnce(async (_ref, _id, options) => {
      const proof = JSON.stringify({ version: 1, operation: "bind", result: { unavailable: "no-controlling-tty" } });
      await options.onOutput?.("stdout", Buffer.from(proof), { stdout: proof.length, stderr: 0 });
      return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: proof.length, stderr: 0 } };
    });
    await expect(f.service.prepare()).resolves.toBe("verified-no-tty");
    expect(f.save).not.toHaveBeenCalled();
    expect(f.guest.getProcess).toHaveBeenCalledTimes(2);
    expect(f.onPreparationFailure).not.toHaveBeenCalled();
    await expect(f.service.resize(100, 30, 1)).rejects.toThrow("not bound");
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["ax_session_pty_unconfirmed\n", undefined],
    ["ax_session_pty_unconfirmed pty_wrapper_identity_changed\n", "pty_wrapper_identity_changed"],
    ["synthetic diagnostic with a private path\n", undefined],
  ])("fails closed on an unsuccessful bind and reports only a safe phase and optional code", async (stderr, helperCode) => {
    const f = fixture();
    f.follow.mockImplementationOnce(async (_ref, _id, options) => {
      await options.onOutput?.("stderr", Buffer.from(stderr), { stdout: 0, stderr: stderr.length });
      return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 75 }, offsets: { stdout: 0, stderr: stderr.length } };
    });
    await expect(f.service.prepare()).rejects.toThrow("binding is unconfirmed");
    expect(f.save).not.toHaveBeenCalled();
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "probe-result", ...(helperCode ? { helperCode } : {}) });
  });
  it.each([0, 2])("reports only bounded chain classes for %i candidates and refuses binding", async (candidates) => {
    const f = fixture();
    const chain = [
      { parent: "node", counts: { shell: 1, script: 0, node: 0, native: 0, other: 0 } },
      { parent: "shell", counts: { shell: 0, script: 0, node: candidates, native: 0, other: 1 } },
    ];
    const stderr = `ax_session_pty_unconfirmed pty_native_chain_ambiguous\nax_session_pty_chain ${JSON.stringify(chain)}\n`;
    f.follow.mockImplementationOnce(async (_ref, _id, options) => {
      await options.onOutput?.("stderr", Buffer.from(stderr), { stdout: 0, stderr: stderr.length });
      return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 75 }, offsets: { stdout: 0, stderr: stderr.length } };
    });
    await expect(f.service.prepare()).rejects.toThrow("binding is unconfirmed");
    expect(f.save).not.toHaveBeenCalled();
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "probe-result", helperCode: "pty_native_chain_ambiguous", chain });
  });
  it.each(["\n", "\nextra stderr\n"])("rejects a diagnostic frame with trailing records %j", async suffix => {
    const f = fixture();
    const chain = [{ parent: "node", counts: { shell: 0, script: 0, node: 2, native: 0, other: 0 } }];
    const stderr = `ax_session_pty_unconfirmed pty_native_chain_ambiguous\nax_session_pty_chain ${JSON.stringify(chain)}\n${suffix}`;
    f.follow.mockImplementationOnce(async (_ref, _id, options) => {
      await options.onOutput?.("stderr", Buffer.from(stderr), { stdout: 0, stderr: stderr.length });
      return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 75 }, offsets: { stdout: 0, stderr: stderr.length } };
    });
    await expect(f.service.prepare()).rejects.toThrow("binding is unconfirmed");
    expect(f.save).not.toHaveBeenCalled();
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "probe-result" });
  });
  it("discards a malformed chain report with extra data", async () => {
    const f = fixture();
    const chain = [{ parent: "node", counts: { shell: 0, script: 0, node: 2, native: 0, other: 0 }, extra: "/workspace/private" }];
    const stderr = `ax_session_pty_unconfirmed pty_native_chain_ambiguous\nax_session_pty_chain ${JSON.stringify(chain)}\n`;
    f.follow.mockImplementationOnce(async (_ref, _id, options) => {
      await options.onOutput?.("stderr", Buffer.from(stderr), { stdout: 0, stderr: stderr.length });
      return { process: { processId: "helper", state: "PROCESS_STATE_EXITED", exitCode: 75 }, offsets: { stdout: 0, stderr: stderr.length } };
    });
    await expect(f.service.prepare()).rejects.toThrow("binding is unconfirmed");
    expect(f.save).not.toHaveBeenCalled();
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "probe-result", helperCode: "pty_native_chain_ambiguous" });
  });
  it("keeps a previously confirmed binding fenced if its image evidence disappears", async () => {
    const f = fixture();
    await f.service.prepare();
    f.files.delete(f.manifest);
    await expect(createAxSessionTerminal(f.options).prepare()).rejects.toThrow("binding already exists");
    expect(f.checkpoint().terminalPty?.binding).toEqual(f.binding);
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it("keeps an unconfirmed probe read closed and reports its gRPC code", async () => {
    const f = fixture();
    f.follow.mockRejectedValueOnce(Object.assign(new Error("synthetic deadline"), { code: 4 }));
    await expect(f.service.prepare()).rejects.toThrow("synthetic deadline");
    expect(f.save).not.toHaveBeenCalled();
    expect(f.onPreparationFailure).toHaveBeenCalledWith({ stage: "probe-result", grpcCode: 4 });
  });
  it.each(["owner", "sandbox", "image-hash", "wrapper-command", "wrapper-replaced"])("rejects %s before advertising capability", async kind => {
    const f = fixture();
    if (kind === "owner") f.assertOpen.mockRejectedValue(new Error("closed"));
    if (kind === "sandbox") f.assertSandbox.mockRejectedValue(new Error("changed"));
    if (kind === "image-hash") f.files.set("/usr/local/bin/node", Buffer.from("changed"));
    if (kind === "wrapper-command") f.p.command = ["sleep", "infinity"];
    if (kind === "wrapper-replaced") vi.mocked(f.guest.getProcess).mockResolvedValueOnce(f.p).mockResolvedValueOnce({ ...f.p, pid: 999 });
    await expect(f.service.prepare()).rejects.toThrow(); expect(f.save).not.toHaveBeenCalled();
    if (kind !== "wrapper-replaced") expect(f.start).not.toHaveBeenCalled();
  });
  it("preserves a lost resize launch intent across a new observer without replay", async () => {
    const f = fixture(); await f.service.prepare(); f.start.mockRejectedValueOnce(new Error("lost reply"));
    await expect(f.service.resize(189, 64, 1)).rejects.toThrow("lost reply");
    expect(f.checkpoint().terminalPty?.resize?.phase).toBe("pending");
    const recovered = createAxSessionTerminal(f.options);
    await expect(recovered.prepare()).rejects.toThrow("input remains fenced");
    await expect(f.service.resize(189, 64, 2)).rejects.toThrow("unconfirmed");
    expect(f.start).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, 4])("diagnoses the first unconfirmed pending readback without starting another helper (RPC %s)", async code => {
    const f = fixture(); await f.service.prepare();
    f.start.mockRejectedValueOnce(new Error("lost resize launch reply"));
    await expect(f.service.resize(189, 64, 1)).rejects.toThrow("lost resize launch reply");
    const pending = f.checkpoint().terminalPty;
    const read = f.guest.readFile;
    if (code !== undefined) f.guest.readFile = async function* (...args) {
      if (args[1].endsWith("/result.json")) throw Object.assign(new Error("synthetic deadline"), { code });
      yield* read(...args);
    };
    await expect(createAxSessionTerminal(f.options).recoverPending()).rejects.toThrow(
      code === undefined ? "input remains fenced" : "synthetic deadline",
    );
    expect(f.onPreparationFailure).toHaveBeenCalledOnce();
    expect(f.onPreparationFailure).toHaveBeenCalledWith({
      stage: "pending-readback", ...(code === undefined ? {} : { grpcCode: code }),
    });
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.checkpoint().terminalPty).toEqual(pending);
  });
  it("confirms exact durable readback even when the original observer disconnects during the helper", async () => {
    const f = fixture(); await f.service.prepare(); let connected = true;
    const follow = f.follow.getMockImplementation()!;
    f.follow.mockImplementationOnce(async (...args) => { const result = await follow(...args); connected = false; return result; });
    const authorize = vi.fn(async () => { if (!connected) throw new Error("socket detached"); });
    expect(await f.service.resize(189, 64, 1, authorize)).toEqual({ cols: 189, rows: 64 });
    expect(f.checkpoint().terminalPty?.resize?.phase).toBe("confirmed"); expect(authorize).toHaveBeenCalledOnce();
  });
  it("finishes an admitted intent once when socket ownership changes during pending persistence", async () => {
    const f = fixture(); await f.service.prepare(); let connected = true;
    const save = f.save.getMockImplementation()!;
    f.save.mockImplementationOnce(async terminal => { await save(terminal); connected = false; });
    const authorize = vi.fn(async () => { if (!connected) throw new Error("geometry moved during save"); });
    expect(await f.service.resize(189, 64, 1, authorize)).toEqual({ cols: 189, rows: 64 });
    expect(f.checkpoint().terminalPty?.resize?.phase).toBe("confirmed"); expect(authorize).toHaveBeenCalledOnce();
    expect(f.start.mock.calls.filter(c => c[1].command[1] === "/opt/ci-agent/ax-execute.mjs")).toHaveLength(1);
    expect(f.saved.map(s => s.resize?.phase)).toEqual([undefined, "pending", "confirmed"]);
  });
  it("recovers only a saved durable resize and inspects the same frozen PTY without another ioctl", async () => {
    const f = fixture(); await f.service.prepare();
    f.save.mockImplementationOnce(async terminal => f.setCheckpoint({ ...f.checkpoint(), terminalPty: terminal }));
    f.save.mockRejectedValueOnce(new Error("confirmation save lost"));
    await expect(f.service.resize(189, 64, 1)).rejects.toThrow("save lost");
    const startCount = f.start.mock.calls.length;
    expect(await createAxSessionTerminal(f.options).recoverPending()).toBe(true);
    expect(f.checkpoint().terminalPty?.resize?.phase).toBe("confirmed");
    expect(f.start.mock.calls.slice(startCount).map(c => c[1].command[2])).toEqual(["inspect"]);
    expect(f.guest.writeFile).toHaveBeenCalledTimes(1);
  });
  it("keeps a durable resize fenced when current frozen-PTY dimensions differ or the original result is corrupt", async () => {
    const f = fixture(); await f.service.prepare();
    f.save.mockImplementationOnce(async terminal => f.setCheckpoint({ ...f.checkpoint(), terminalPty: terminal }));
    f.save.mockRejectedValueOnce(new Error("confirmation save lost"));
    await expect(f.service.resize(189, 64, 1)).rejects.toThrow(); f.setReadback({ cols: 120, rows: 40 });
    await expect(createAxSessionTerminal(f.options).recoverPending()).rejects.toThrow("receipt differs");
    expect(f.checkpoint().terminalPty?.resize?.phase).toBe("pending");
    const pending = f.checkpoint().terminalPty!, execution = pending.resize!.execution;
    f.files.set(`${execution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: "f".repeat(64), exitCode: 0 })));
    const count = f.start.mock.calls.length;
    await expect(recoverAxSessionTerminalResize(f.guest, pending)).rejects.toThrow("Invalid AX execution result");
    expect(f.start).toHaveBeenCalledTimes(count);
  });
  it("does not confirm a mismatching readback or silently rebind a changed birth", async () => {
    const f = fixture(); await f.service.prepare(); f.setReadback({ cols: 120, rows: 40 });
    await expect(f.service.resize(189, 64, 1)).rejects.toThrow("readback");
    expect(f.checkpoint().terminalPty?.resize?.phase).toBe("pending");
    const other = fixture(); await other.service.prepare(); other.binding.native.startTicks = "999";
    await expect(createAxSessionTerminal(other.options).prepare()).rejects.toThrow("refusing rebinding");
    expect(other.saved).toHaveLength(1);
  });
  it.each(["upload", "dispatch-guard"])("leaves no durable intent when the planned resize fails before StartProcess (%s)", async failure => {
    const f = fixture(); await f.service.prepare();
    if (failure === "upload") vi.mocked(f.guest.writeFile).mockImplementationOnce(async () => {
      expect(f.checkpoint().terminalPty?.resize).toBeUndefined();
      throw new Error("synthetic upload failure");
    });
    else f.assertSandbox.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("synthetic sandbox change"));
    await expect(f.service.resize(189, 64, 1)).rejects.toThrow(failure === "upload" ? "upload failure" : "sandbox change");
    expect(f.saved).toHaveLength(1); expect(f.checkpoint().terminalPty?.resize).toBeUndefined();
    expect(f.start).toHaveBeenCalledOnce();
    // Nothing was dispatched, so neither input nor the next geometry is fenced.
    expect(await createAxSessionTerminal(f.options).recoverPending()).toBe(true);
    expect(await f.service.resize(189, 64, 1)).toEqual({ cols: 189, rows: 64 });
    expect(f.saved.map(s => s.resize?.phase)).toEqual([undefined, "pending", "confirmed"]);
  });
  it("discards a replaced geometry owner only before any resize intent is submitted", async () => {
    const f = fixture(); await f.service.prepare();
    await expect(f.service.resize(189, 64, 1, async () => { throw new Error("owner moved"); })).rejects.toMatchObject({ code: "AX_RESIZE_NOT_SENT" });
    expect(f.saved).toHaveLength(1); expect(f.start).toHaveBeenCalledOnce();
  });
  it("validates immutable checkpoints and refuses pending discard or confirmed execution replay", async () => {
    const f = fixture(); await f.service.prepare(); const bound = f.checkpoint().terminalPty!;
    expect(() => assertAxSessionTerminalState(bound, f.checkpoint().execution, f.checkpoint().processId)).not.toThrow();
    expect(() => assertAxSessionTerminalTransition(bound, { ...bound, binding: { ...bound.binding, bootId: "bad" } })).toThrow("replace");
    f.start.mockRejectedValueOnce(new Error("lost reply")); await expect(f.service.resize(189, 64, 1)).rejects.toThrow();
    const pending = f.checkpoint().terminalPty!, confirmed = { ...pending, resize: { ...pending.resize!, phase: "confirmed" as const } };
    expect(() => assertAxSessionTerminalTransition(pending, bound)).toThrow("discard");
    expect(() => assertAxSessionTerminalTransition(pending, confirmed)).not.toThrow();
    expect(() => assertAxSessionTerminalTransition(confirmed, pending)).toThrow("replay");
  });
});
