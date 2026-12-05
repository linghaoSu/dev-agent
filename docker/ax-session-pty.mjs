import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const STTY = "/usr/bin/stty";
class PtyPreparationError extends Error {
  constructor(code, chain) { super(code); this.chain = chain; }
}
const fail = (code, chain) => { throw new PtyPreparationError(code, chain); };
const hash = value => createHash("sha256").update(value).digest("hex");
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const objectStat = s => Object.fromEntries(["dev", "ino", "rdev", "mode", "size", "mtimeNs", "ctimeNs"].map(k => [k, s[k].toString()]));
function readBounded(filename, limit = 8192) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const b = Buffer.alloc(limit + 1), n = fs.readSync(fd, b, 0, b.length, 0);
    if (n > limit) fail("pty_metadata_limit");
    return b.subarray(0, n);
  } finally { fs.closeSync(fd); }
}
function birth(pid) {
  const text = readBounded(`/proc/${pid}/stat`).toString(), split = text.lastIndexOf(") ");
  if (split < 1 || Number(text.slice(0, text.indexOf(" "))) !== pid) fail("pty_invalid_stat");
  const f = text.slice(split + 2).trim().split(/\s+/);
  if (f.length < 20 || ["Z", "X", "x"].includes(f[0]) || !/^\d+$/.test(f[19])) fail("pty_native_not_live");
  return { startTicks: f[19], ppid: f[1], pgrp: f[2], session: f[3], ttyNr: f[4] };
}
function fileIdentity(filename, limit, expectedHash) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(limit)) fail("pty_invalid_image_file");
    if (expectedHash) {
      const h = createHash("sha256"), b = Buffer.alloc(1024 * 1024); let offset = 0, n;
      while ((n = fs.readSync(fd, b, 0, b.length, offset))) { h.update(b.subarray(0, n)); offset += n; }
      if (offset !== Number(before.size) || h.digest("hex") !== expectedHash) fail("pty_image_hash_changed");
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (!isDeepStrictEqual(objectStat(before), objectStat(after))) fail("pty_image_file_changed");
    return objectStat(before);
  } finally { fs.closeSync(fd); }
}
function metadata(pid, expectedExecutableHash) {
  if (!Number.isSafeInteger(pid) || pid < 2) fail("pty_invalid_pid");
  const before = birth(pid), executable = fs.readlinkSync(`/proc/${pid}/exe`);
  if (!path.isAbsolute(executable) || executable.endsWith(" (deleted)")) fail("pty_invalid_executable");
  const value = { pid, ...before, executable,
    executableStat: fileIdentity(`/proc/${pid}/exe`, 512 * 1024 * 1024, expectedExecutableHash),
    cwd: fs.readlinkSync(`/proc/${pid}/cwd`),
    namespaces: Object.fromEntries(["pid", "mnt", "user"].map(n => [n, fs.readlinkSync(`/proc/${pid}/ns/${n}`)])) };
  if (!isDeepStrictEqual(before, birth(pid))) fail("pty_birth_changed");
  return value;
}
function taskThreads(pid) {
  const threads = fs.readdirSync(`/proc/${pid}/task`);
  if (threads.length > 128 || threads.some(t => !/^\d+$/.test(t))) fail("pty_thread_limit");
  return threads;
}
function childIds(pid) {
  const threads = taskThreads(pid);
  const ids = new Set();
  for (const tid of threads) for (const s of readBounded(`/proc/${pid}/task/${tid}/children`).toString().trim().split(/\s+/).filter(Boolean)) {
    const id = Number(s);
    if (!Number.isSafeInteger(id) || id < 2) fail("pty_invalid_child");
    ids.add(id);
  }
  if (ids.size > 128) fail("pty_child_limit");
  return ids;
}
function childLeaders(ids, observedThreads) {
  const groups = new Map();
  for (const id of ids) {
    // gVisor may include TIDs in children. Only leaders also listed by this parent count.
    try {
      const status = readBounded(`/proc/${id}/status`).toString();
      const pid = [...status.matchAll(/^Pid:[ \t]+([1-9]\d*)$/gm)];
      const group = [...status.matchAll(/^Tgid:[ \t]+([1-9]\d*)$/gm)];
      const tgid = Number(group[0]?.[1]);
      if (pid.length !== 1 || pid[0][1] !== String(id) || group.length !== 1
          || !Number.isSafeInteger(tgid) || !ids.has(tgid)
          || (tgid !== id && !fs.statSync(`/proc/${tgid}/task/${id}`).isDirectory())) fail("pty_invalid_child_group");
      groups.set(id, tgid);
    } catch (error) {
      if (error?.code === "ENOENT" && observedThreads?.has(id)) return undefined;
      throw error;
    }
  }
  const leaders = new Set(groups.values());
  if ([...leaders].some(leader => groups.get(leader) !== leader)) fail("pty_invalid_child_group");
  if (leaders.size > 32) fail("pty_child_limit");
  return [...leaders].sort((a, b) => a - b);
}
function children(pid, boundNative) {
  const observedThreads = boundNative ? new Set(taskThreads(boundNative.pid).map(Number)) : undefined;
  if (observedThreads) observedThreads.delete(boundNative.pid);
  const ids = childIds(pid);
  const leaders = childLeaders(ids, observedThreads);
  if (leaders) return leaders;
  // A previously observed member of the bound native exited. Rescan once,
  // without dropping any unclassified child or relaxing the frozen identities.
  const retry = childIds(pid);
  if (!retry.has(boundNative.pid) || [...ids].some(id => !retry.has(id) && !observedThreads.has(id))
      || birth(boundNative.pid).startTicks !== boundNative.startTicks) fail("pty_native_birth_changed");
  return childLeaders(retry);
}
function tty(pid) {
  const devices = [0, 1, 2].map(fd => {
    const filename = `/proc/${pid}/fd/${fd}`, target = fs.readlinkSync(filename), s = fs.statSync(filename, { bigint: true });
    if (!/^\/dev\/pts\/\d+$/.test(target) || !s.isCharacterDevice()) fail("pty_native_stdio_not_slave_tty");
    return { target, dev: s.dev.toString(), ino: s.ino.toString(), rdev: s.rdev.toString(), mode: s.mode.toString() };
  });
  if (devices.some(d => !isDeepStrictEqual(d, devices[0]))) fail("pty_stdio_identity_changed");
  return devices[0];
}
function verifyPins(pins) {
  if (!pins || !digest(pins.moduleHash) || !digest(pins.sttyHash) || !digest(pins.nodeHash) || !digest(pins.nativeHash)
      || !/^\/pnpm\/global\/5\/.+\/vendor\/(?:x86_64|aarch64)-unknown-linux-musl\/(?:codex|bin)\/codex$/.test(pins.nativePath)) fail("pty_invalid_image_pins");
  fileIdentity(fileURLToPath(import.meta.url), 1024 * 1024, pins.moduleHash);
  fileIdentity(process.execPath, 512 * 1024 * 1024, pins.nodeHash);
  fileIdentity(STTY, 1024 * 1024, pins.sttyHash);
}
function checkScope(scope) {
  if (process.platform !== "linux" || !scope || !Number.isSafeInteger(scope.wrapperPid) || scope.wrapperPid < 2
      || !Array.isArray(scope.command) || scope.command.length !== 5 || scope.command[0] !== "node"
      || scope.command[1] !== "/opt/ci-agent/ax-execute.mjs" || !digest(scope.command[4])
      || scope.command.slice(2, 4).some(s => typeof s !== "string" || !s.startsWith("/workspace/") || /[\x00-\x1f\x7f]/.test(s))
      || typeof scope.cwd !== "string" || !scope.cwd.startsWith("/workspace/") || /[\x00-\x1f\x7f]/.test(scope.cwd)) fail("pty_invalid_scope");
}
function wrapper(scope, pins, hashExecutable = false) {
  const value = metadata(scope.wrapperPid, hashExecutable ? pins.nodeHash : undefined);
  const argv = readBounded(`/proc/${scope.wrapperPid}/cmdline`, 16384).toString().split("\0");
  if (argv.pop() !== "" || !isDeepStrictEqual(argv, scope.command) || value.executable !== "/usr/local/bin/node"
      || value.cwd !== path.dirname(scope.command[2])) fail("pty_wrapper_identity_changed");
  return value;
}

function executableClass(executable, nativePath) {
  if (executable === nativePath) return "native";
  if (executable === "/usr/bin/script") return "script";
  if (executable === "/usr/local/bin/node") return "node";
  if (["/usr/bin/bash", "/usr/bin/dash", "/usr/bin/sh"].includes(executable)) return "shell";
  return "other";
}

/** Only a known wrapper with the exact sealed public launch identity can bind.
 * Native argv/env/history/TTY contents are never read. Native image hashing is
 * done once here; subsequent operations compare the saved inode/stat and birth. */
export function bindSessionPty(scope, pins) {
  checkScope(scope); verifyPins(pins);
  const anchor = wrapper(scope, pins, true), chain = [anchor], seen = new Set([anchor.pid]);
  const observed = [];
  let current = anchor, scriptSeen = false, native;
  for (let depth = 0; depth < 8; depth++) {
    const ids = children(current.pid), candidates = [];
    const counts = { shell: 0, script: 0, node: 0, native: 0, other: 0 };
    for (const pid of ids) {
      const item = metadata(pid);
      if (item.ppid !== String(current.pid) || !isDeepStrictEqual(item.namespaces, anchor.namespaces)) fail("pty_descendant_identity_changed");
      const kind = executableClass(item.executable, pins.nativePath);
      counts[kind]++;
      if (kind !== "other") candidates.push(item);
    }
    observed.push({ parent: executableClass(current.executable, pins.nativePath), counts });
    if (candidates.length !== 1) fail("pty_native_chain_ambiguous", observed);
    current = candidates[0];
    if (seen.has(current.pid)) fail("pty_native_chain_cycle");
    seen.add(current.pid); chain.push(current);
    if (current.executable === "/usr/bin/script") scriptSeen = true;
    if (current.executable === pins.nativePath) {
      native = metadata(current.pid, pins.nativeHash); break;
    }
  }
  if (!native || !scriptSeen || native.cwd !== scope.cwd) fail("pty_native_binding_missing");
  const binding = { version: 1, scope, bootId: readBounded("/proc/sys/kernel/random/boot_id", 128).toString().trim(),
    chain: chain.map(item => item.pid === native.pid ? native : item), native };
  try {
    // The process can have all three stdio handles on the same slave without
    // a controlling terminal in proc stat. Resizing uses that held slave FD.
    binding.tty = tty(native.pid);
  } catch (error) {
    if (native.ttyNr !== "0" || !(error instanceof PtyPreparationError) ||
        error.message !== "pty_native_stdio_not_slave_tty") throw error;
    assertChain(binding, pins);
    return { unavailable: "no-controlling-tty" };
  }
  assertBinding(binding, pins);
  return binding;
}
function assertChain(binding, pins) {
  if (!binding || binding.version !== 1 || typeof binding.bootId !== "string" || !Array.isArray(binding.chain)
      || binding.chain.length < 2 || binding.chain.length > 9 || binding.chain.at(-1)?.pid !== binding.native?.pid) fail("pty_invalid_binding");
  checkScope(binding.scope);
  if (readBounded("/proc/sys/kernel/random/boot_id", 128).toString().trim() !== binding.bootId
      || !isDeepStrictEqual(wrapper(binding.scope, pins), binding.chain[0])) fail("pty_wrapper_birth_changed");
  for (let i = 1; i < binding.chain.length; i++) {
    const saved = binding.chain[i], parent = binding.chain[i - 1];
    const leaders = children(parent.pid, i === binding.chain.length - 1 ? saved : undefined);
    if (!isDeepStrictEqual(metadata(saved.pid), saved) || saved.ppid !== String(parent.pid) || !leaders.includes(saved.pid)) fail("pty_native_birth_changed");
    if (i === binding.chain.length - 1 && leaders.some(pid => pid !== saved.pid
        && executableClass(metadata(pid).executable, pins.nativePath) !== "other")) fail("pty_native_chain_ambiguous");
  }
  if (binding.native.executable !== pins.nativePath || !isDeepStrictEqual(binding.native, binding.chain.at(-1))) fail("pty_native_identity_changed");
}
function assertBinding(binding, pins) {
  assertChain(binding, pins);
  if (!isDeepStrictEqual(tty(binding.native.pid), binding.tty)) fail("pty_native_identity_changed");
}
async function stty(fd, executableFd, args) {
  // Node execFile ignores stdio; spawn inherits the already-held TTY and
  // executable FDs. A PID is never reopened after the operation starts.
  const child = spawn("/proc/self/fd/3", args, { stdio: [fd, "pipe", "pipe", executableFd], env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" } });
  const chunks = []; let count = 0, errors = 0;
  child.stdout.on("data", b => { count += b.length; if (count > 4096) child.kill("SIGKILL"); else chunks.push(b); });
  child.stderr.on("data", b => { errors += b.length; if (errors > 4096) child.kill("SIGKILL"); });
  const outcome = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("pty_stty_deadline_unknown")); }, 2000);
    child.once("error", () => { clearTimeout(timer); reject(new Error("pty_stty_start_unknown")); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  if (outcome.code !== 0 || outcome.signal || count > 4096 || errors) fail("pty_stty_result_unconfirmed");
  return Buffer.concat(chunks).toString("ascii").trim();
}
export async function resizeSessionPty(binding, pins, cols, rows) {
  if (!Number.isSafeInteger(cols) || cols < 2 || cols > 500 || !Number.isSafeInteger(rows) || rows < 2 || rows > 400) fail("pty_invalid_dimensions");
  return operateSessionPty(binding, pins, { cols, rows });
}
/** Inspect only the frozen binding and held slave FD. No rediscovery or ioctl. */
export async function inspectSessionPty(binding, pins) { return operateSessionPty(binding, pins); }
async function operateSessionPty(binding, pins, resize) {
  verifyPins(pins); assertBinding(binding, pins);
  const fd = fs.openSync(`/proc/${binding.native.pid}/fd/0`, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
  let executableFd;
  try {
    const s = fs.fstatSync(fd, { bigint: true });
    const held = { dev: s.dev.toString(), ino: s.ino.toString(), rdev: s.rdev.toString(), mode: s.mode.toString() };
    if (!s.isCharacterDevice() || !isDeepStrictEqual(held, Object.fromEntries(Object.entries(binding.tty).filter(([k]) => k !== "target")))) fail("pty_held_fd_changed");
    assertBinding(binding, pins);
    if (fs.realpathSync(STTY) !== STTY) fail("pty_stty_path_changed");
    executableFd = fs.openSync(STTY, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const executableStat = objectStat(fs.fstatSync(executableFd, { bigint: true }));
    if (!isDeepStrictEqual(executableStat, fileIdentity(STTY, 1024 * 1024, pins.sttyHash))) fail("pty_stty_identity_changed");
    const termios = await stty(fd, executableFd, ["-g"]);
    assertBinding(binding, pins);
    if (resize) await stty(fd, executableFd, ["rows", String(resize.rows), "cols", String(resize.cols)]);
    const size = await stty(fd, executableFd, ["size"]), match = /^(\d+) (\d+)$/.exec(size);
    if (!match || await stty(fd, executableFd, ["-g"]) !== termios) fail("pty_resize_result_unconfirmed");
    const rows = Number(match[1]), cols = Number(match[2]);
    if (resize && (resize.rows !== rows || resize.cols !== cols)) fail("pty_resize_result_unconfirmed");
    assertBinding(binding, pins);
    if (!isDeepStrictEqual(executableStat, objectStat(fs.fstatSync(executableFd, { bigint: true })))) fail("pty_stty_changed_after_resize_unknown");
    return { cols, rows };
  } finally { if (executableFd !== undefined) fs.closeSync(executableFd); fs.closeSync(fd); }
}
function bindFailureCode(error) {
  if (error instanceof PtyPreparationError) return error.message;
  if (error?.code !== "ENOENT") return ["EACCES", "EPERM"].includes(error?.code) ? error.code : undefined;
  const missing = error.path;
  if (typeof missing !== "string") return "ENOENT";
  if ([STTY, process.execPath, fileURLToPath(import.meta.url)].includes(missing)) return "pty_missing_pinned_file";
  if (missing === "/proc/sys/kernel/random/boot_id") return "pty_missing_boot_id";
  if (/^\/proc\/\d+\/task(?:\/\d+\/children)?$/.test(missing)) return "pty_missing_children";
  if (/^\/proc\/\d+\/task\/\d+$/.test(missing)) return "pty_missing_thread";
  if (/^\/proc\/\d+\/ns\/(pid|mnt|user)$/.test(missing)) return "pty_missing_namespace";
  if (/^\/proc\/\d+\/fd\/[012]$/.test(missing)) return "pty_missing_stdio";
  const field = /^\/proc\/\d+\/(stat|status|exe|cwd|cmdline)$/.exec(missing)?.[1];
  return field ? `pty_missing_proc_${field}` : "ENOENT";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || !["bind", "inspect", "resize"].includes(process.argv[2]) || process.argv[3].length > 32768) fail("pty_invalid_command");
    const input = JSON.parse(process.argv[3]);
    const result = process.argv[2] === "bind" ? bindSessionPty(input.scope, input.pins)
      : process.argv[2] === "inspect" ? await inspectSessionPty(input.binding, input.pins)
      : await resizeSessionPty(input.binding, input.pins, input.cols, input.rows);
    process.stdout.write(JSON.stringify({ version: 1, operation: process.argv[2], result }) + "\n");
  } catch (error) {
    // Bind has no mutation. Report only codes emitted by this helper or a
    // small allowlist of errno values, never filesystem or process details.
    const reason = process.argv[2] === "bind" ? bindFailureCode(error) : undefined;
    process.stderr.write(reason ? `ax_session_pty_unconfirmed ${reason}\n` : "ax_session_pty_unconfirmed\n");
    if (reason === "pty_native_chain_ambiguous" && error instanceof PtyPreparationError && error.chain) {
      process.stderr.write(`ax_session_pty_chain ${JSON.stringify(error.chain)}\n`);
    }
    process.exitCode = 75;
  }
}
