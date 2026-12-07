import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { TerminalResizePreparation } from "@ci-agent/runner/src/agent-runner.ts";
import type { AxGuestClient, AxProcess } from "@ci-agent/runner/src/ax/guest.ts";
import { AX_INTERACTIVE_HANDOFF, isAxReadFileNotFoundError, planAxExecution, uploadAxExecution, startAxExecution, followAxExecution, recoverAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxSessionCheckpoint } from "./runtime.ts";
import { assertAxSessionTerminalState, type AxSessionPtyBinding, type AxSessionTerminalState } from "./terminal-state.ts";

const MANIFEST = "/opt/ci-agent/codex-controlled-image-pins.json", MODULE = "/opt/ci-agent/ax-session-pty.mjs";
const NODE = "/usr/local/bin/node";
const NODE_ATTESTATION_TIMEOUT_MS = 60_000;
const TERMINAL_HANDOFF_TIMEOUT_MS = 30_000;
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const APP_SERVER_MODULE = "/opt/ci-agent/ax-codex-session-server.mjs";
const EXECUTOR_RELAY_MODULE = "/opt/ci-agent/ax-codex-session-relay.mjs";

/** Older pinned images keep the embedded Codex launch and cannot opt into this protocol. */
export async function axSessionNativeAppServerMode(guest: AxGuestClient, checkpoint: AxSessionCheckpoint,
  signal: AbortSignal, pairAvailable: boolean): Promise<false | "single" | "paired"> {
  if (!checkpoint.sandboxImage?.includes("@sha256:")) return false;
  const task = checkpoint.execution.task;
  const readImageFile = async (filename: string) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of guest.readFile(task, filename, signal)) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) throw new Error("AX Codex Session image evidence is too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  let raw;
  try { raw = await readImageFile(MANIFEST); }
  catch (error) { if (isAxReadFileNotFoundError(error)) return false; throw error; }
  const manifest = JSON.parse(raw.toString("utf8"));
  if (manifest.sessionAppServer === undefined) return false;
  if (manifest.version !== 1 || manifest.backend !== "ax" || !digest(manifest.sessionAppServer)
      || createHash("sha256").update(await readImageFile(APP_SERVER_MODULE)).digest("hex") !== manifest.sessionAppServer) {
    throw new Error("AX Codex Session app-server image does not match its pin");
  }
  if (!pairAvailable || manifest.sessionExecutorRelay === undefined) return "single";
  if (!digest(manifest.sessionExecutorRelay) ||
      createHash("sha256").update(await readImageFile(EXECUTOR_RELAY_MODULE)).digest("hex") !== manifest.sessionExecutorRelay) {
    throw new Error("AX Codex Session executor relay image does not match its pin");
  }
  return "paired";
}

type Pins = { moduleHash: string; sttyHash: string; nodeHash: string; nativeHash: string; nativePath: string };
type PreparationStage = "ownership" | "pending-readback" | "manifest" | "image-pins" | "wrapper" | "native-handoff" | "probe-launch" | "probe-result" | "binding";
const ptyProcessKinds = ["shell", "script", "node", "native", "other"] as const;
type PtyProcessKind = typeof ptyProcessKinds[number];
type PtyChainStep = { parent: PtyProcessKind; counts: Record<PtyProcessKind, number> };
export type PreparationDiagnostic = { stage: PreparationStage; helperCode?: string; grpcCode?: number; chain?: PtyChainStep[] };

function ptyChainDiagnostic(receipt: string): PtyChainStep[] | undefined {
  if (!receipt.startsWith("ax_session_pty_chain ") || receipt.length > 1536) return;
  let decoded: unknown;
  try { decoded = JSON.parse(receipt.slice("ax_session_pty_chain ".length)); } catch { return; }
  if (!Array.isArray(decoded) || decoded.length < 1 || decoded.length > 8) return;
  const chain: PtyChainStep[] = [];
  for (const step of decoded) {
    if (!step || Object.keys(step).length !== 2 || !ptyProcessKinds.includes(step.parent)
        || !step.counts || Object.keys(step.counts).length !== ptyProcessKinds.length) return;
    const counts = step.counts as PtyChainStep["counts"];
    const total = ptyProcessKinds.reduce((sum, kind) => sum + counts[kind], 0);
    if (!ptyProcessKinds.every(kind => Number.isSafeInteger(counts[kind]) && counts[kind] >= 0)
        || total > 32 || (total - counts.other === 1) !== (chain.length < decoded.length - 1)) return;
    chain.push({ parent: step.parent, counts });
  }
  return chain;
}
/** Only observe the original sealed helper result; never upload/start/replay it.
 * A confirmed resize is not evidence that the native writer has stopped. */
export async function recoverAxSessionTerminalResize(
  guest: AxGuestClient,
  terminal: AxSessionTerminalState,
  options: { signal?: AbortSignal; closedSession?: boolean } = {},
): Promise<AxSessionTerminalState | undefined> {
  const pending = terminal.resize;
  if (pending?.phase !== "pending") return terminal;
  const chunks: Buffer[] = []; let bytes = 0, stderr = 0;
  const result = await recoverAxExecution(guest, pending.execution, { signal: options.signal, onOutput: (source, b) => {
    bytes += b.length; if (bytes > 4096) throw new Error("AX Session resize receipt is too large");
    if (source === "stderr") stderr += b.length; else chunks.push(b);
  } });
  // The failed helper does not establish terminal geometry. For a closed
  // Session, retire the exact agent and its sandbox even though resize failed.
  if (!result || (options.closedSession && result.exitCode !== 0)) return undefined;
  const proof = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (result.exitCode !== 0 || stderr || proof.version !== 1 || proof.operation !== "resize" || proof.result?.cols !== pending.cols || proof.result?.rows !== pending.rows)
    throw new Error("AX Session terminal resize readback is unconfirmed");
  return { ...terminal, resize: { ...pending, phase: "confirmed" } };
}
/** Scope is supplied by the Session coordinator, never by a terminal frame. */
export function createAxSessionTerminal(input: {
  guest: AxGuestClient; cwd: string;
  handoff?: string;
  checkpoint: () => AxSessionCheckpoint;
  save: (terminal: AxSessionTerminalState) => Promise<void>;
  assertOpen: () => Promise<void>;
  assertSandbox: () => Promise<void>;
  onPreparationFailure?: (diagnostic: PreparationDiagnostic) => void;
}) {
  let pins: Pins | undefined;
  type Preparation = { controller: AbortController; result: Promise<TerminalResizePreparation>; waiters: number; settled: boolean };
  let preparing: Preparation | undefined;
  const state = () => input.checkpoint();
  const guard = async () => { await input.assertOpen(); await input.assertSandbox(); };
  const wrapper = async (): Promise<AxProcess> => {
    const cp = state(), saved = cp.processId;
    if (!saved || cp.phase !== "running") throw new Error("AX Session terminal process is not running");
    const p = await input.guest.getProcess(cp.execution.task, saved);
    if (p.state !== "PROCESS_STATE_RUNNING" || p.processId !== saved || !Number.isSafeInteger(p.pid) || p.pid! < 2
        || !isDeepStrictEqual(p.command, ["node", "/opt/ci-agent/ax-execute.mjs", cp.execution.requestPath, cp.execution.directory, cp.execution.requestHash]))
      throw new Error("AX Session terminal wrapper identity is unconfirmed");
    return p;
  };
  const read = async (filename: string, limit: number, signal: AbortSignal, task = state().execution.task) => {
    const chunks: Buffer[] = []; let size = 0;
    for await (const b of input.guest.readFile(task, filename, signal)) {
      size += b.length; if (size > limit) throw new Error("AX Session terminal image evidence is too large"); chunks.push(b);
    }
    return Buffer.concat(chunks);
  };
  const hashFile = async (filename: string, limit: number, expected: string, signal: AbortSignal) => {
    const h = createHash("sha256"); let size = 0;
    for await (const b of input.guest.readFile(state().execution.task, filename, signal, filename === NODE ? NODE_ATTESTATION_TIMEOUT_MS : undefined)) {
      size += b.length; if (size > limit) throw new Error("AX Session terminal image executable is too large"); h.update(b);
    }
    if (!size || h.digest("hex") !== expected) throw new Error("AX Session terminal image content changed");
  };
  async function prepareBinding(diagnostic: PreparationDiagnostic, signal: AbortSignal): Promise<TerminalResizePreparation> {
    await guard();
    signal.throwIfAborted();
    const cp = state(), image = cp.sandboxImage;
    diagnostic.stage = "pending-readback";
    const recovered = cp.terminalPty?.resize?.phase === "pending" ? await recoverAxSessionTerminalResize(input.guest, cp.terminalPty, { signal }) : undefined;
    if (cp.terminalPty?.resize?.phase === "pending" && !recovered) throw new Error("AX Session terminal resize is unconfirmed; input remains fenced");
    // Legacy images/records remain usable with the original stream protocol.
    const unsupported = async () => {
      await guard();
      if (state().terminalPty) throw new Error("AX Session terminal binding already exists");
      return false;
    };
    diagnostic.stage = "manifest";
    if (!image || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image)) return unsupported();
    let raw: Buffer;
    try { raw = await read(MANIFEST, 64 * 1024, signal); } catch (e) { if (isAxReadFileNotFoundError(e)) return unsupported(); throw e; }
    const m = JSON.parse(raw.toString("utf8"));
    if (!m.sessionPty) return unsupported();
    if (m.version !== 1 || m.backend !== "ax" || m.platform !== "linux" || !["amd64", "arm64"].includes(m.arch)
        || !digest(m.sessionPty.moduleHash) || !digest(m.sessionPty.sttyHash) || !digest(m.helpers?.executeModuleHash)
        || m.executables?.node?.path !== NODE || !digest(m.executables.node.sha256)
        || !digest(m.executables?.codex?.sha256) || !/^\/pnpm\/global\/5\/.+\/vendor\/(?:x86_64|aarch64)-unknown-linux-musl\/(?:codex|bin)\/codex$/.test(m.executables.codex.path))
      throw new Error("AX Session terminal image manifest is invalid");
    const nextPins: Pins = { moduleHash: m.sessionPty.moduleHash, sttyHash: m.sessionPty.sttyHash,
      nodeHash: m.executables.node.sha256, nativeHash: m.executables.codex.sha256, nativePath: m.executables.codex.path };
    diagnostic.stage = "image-pins";
    for (const [filename, limit, expected] of [[MODULE, 1024 * 1024, nextPins.moduleHash], ["/usr/bin/stty", 1024 * 1024, nextPins.sttyHash],
      ["/opt/ci-agent/ax-execute.mjs", 1024 * 1024, m.helpers.executeModuleHash], [NODE, 512 * 1024 * 1024, nextPins.nodeHash]] as const) await hashFile(filename, limit, expected, signal);
    if (!raw.equals(await read(MANIFEST, 64 * 1024, signal))) throw new Error("AX Session terminal image manifest changed");
    diagnostic.stage = "wrapper";
    const manifestHash = createHash("sha256").update(raw).digest("hex"), before = await wrapper();
    const scope = { wrapperPid: before.pid!, command: before.command!, cwd: input.cwd };
    const previous = cp.terminalPty, operation = previous ? "inspect" : "bind";
    if (previous && (previous.image !== image || previous.manifestHash !== manifestHash || !isDeepStrictEqual(previous.binding.scope, scope)))
      throw new Error("AX Session terminal birth or image changed; refusing rebinding");
    if (!previous && input.handoff !== undefined) {
      diagnostic.stage = "native-handoff";
      const expected = Buffer.from(input.handoff);
      const marker = `${cp.execution.directory}/private/${AX_INTERACTIVE_HANDOFF}`;
      const waiting = AbortSignal.any([signal, AbortSignal.timeout(TERMINAL_HANDOFF_TIMEOUT_MS)]);
      // This file comes from the sealed request and only schedules the probe.
      // The live wrapper and the image-pinned Guest proof still bind identity.
      for (;;) {
        waiting.throwIfAborted();
        let observed: Buffer;
        try { observed = await read(marker, expected.length, waiting, cp.execution.task); }
        catch (error) {
          if (!isAxReadFileNotFoundError(error)) throw error;
          await delay(200, undefined, { signal: waiting });
          continue;
        }
        if (!observed.equals(expected)) throw new Error("AX Session terminal handoff is unconfirmed");
        break;
      }
      await guard();
      if (!isDeepStrictEqual(before, await wrapper())) throw new Error("AX Session terminal wrapper changed before binding");
    }
    async function readProbe(canRetry: boolean) {
      signal.throwIfAborted();
      diagnostic.stage = "probe-launch";
      const probe = await input.guest.startProcess(cp.execution.task, {
        command: ["/usr/local/bin/node", MODULE, operation, JSON.stringify(previous ? { binding: previous.binding, pins: nextPins } : { scope, pins: nextPins })], cwd: "/workspace", timeoutMs: 15_000,
        env: { HOME: "/workspace", PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
      }, signal);
      diagnostic.stage = "probe-result";
      const chunks: Buffer[] = [], errors: Buffer[] = []; let bytes = 0;
      const observed = await input.guest.followProcess(cp.execution.task, probe.processId, { timeoutMs: 15_000, signal, onOutput: (source, b) => {
        bytes += b.length; if (bytes > 32768) throw new Error("AX Session terminal binding evidence is too large");
        if (source === "stderr") { if (b.length) errors.push(b); }
        else chunks.push(b);
      } });
      if (observed.process.exitCode !== 0 || errors.length) {
        const lines = Buffer.concat(errors).toString("utf8").split("\n");
        const [reason, receipt, tail] = lines;
        const code = /^ax_session_pty_unconfirmed (pty_[a-z0-9_]{1,50}|EACCES|EPERM|ENOENT)$/.exec(reason ?? "")?.[1];
        const reasonOnly = lines.length === 2 && receipt === "";
        const withChain = code === "pty_native_chain_ambiguous" && lines.length === 3 && Boolean(receipt) && tail === "";
        if (canRetry && observed.process.exitCode === 75 && code === "ENOENT" && reasonOnly && !chunks.length) return undefined;
        if (code && (reasonOnly || withChain)) {
          diagnostic.helperCode = code;
          if (code === "pty_native_chain_ambiguous" && receipt) {
            const chain = ptyChainDiagnostic(receipt);
            if (chain) diagnostic.chain = chain;
          }
        }
        throw new Error("AX Session terminal binding is unconfirmed");
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    let proof = await readProbe(!previous);
    if (proof === undefined) {
      // A descendant can disappear while the initial read-only bind enumerates /proc.
      await delay(200, undefined, { signal });
      diagnostic.stage = "wrapper";
      await guard();
      if (!isDeepStrictEqual(before, await wrapper())) throw new Error("AX Session terminal wrapper changed before binding retry");
      proof = await readProbe(false);
    }
    if (proof.version === 1 && proof.operation === "bind" && !previous &&
        isDeepStrictEqual(proof.result, { unavailable: "no-controlling-tty" })) {
      diagnostic.stage = "binding";
      if (!isDeepStrictEqual(before, await wrapper())) throw new Error("AX Session terminal wrapper changed during binding");
      await unsupported();
      return "verified-no-tty";
    }
    if (proof.version !== 1 || proof.operation !== operation || (!previous && !isDeepStrictEqual(proof.result?.scope, scope)) ||
        (previous && (!Number.isSafeInteger(proof.result?.cols) || !Number.isSafeInteger(proof.result?.rows))) ||
        (recovered && (proof.result?.cols !== recovered.resize!.cols || proof.result?.rows !== recovered.resize!.rows))) throw new Error("AX Session terminal binding receipt differs");
    diagnostic.stage = "binding";
    const terminal: AxSessionTerminalState = previous ?? { version: 1, image, manifestHash, processId: cp.processId!, binding: proof.result as AxSessionPtyBinding };
    assertAxSessionTerminalState(terminal, cp.execution, cp.processId);
    if (!isDeepStrictEqual(before, await wrapper())) throw new Error("AX Session terminal wrapper changed during binding");
    await guard();
    signal.throwIfAborted();
    if (recovered) await input.save(recovered);
    else if (!previous) await input.save(terminal);
    await guard(); pins = nextPins;
    return true;
  }
  async function prepare(signal: AbortSignal): Promise<TerminalResizePreparation> {
    const diagnostic: PreparationDiagnostic = { stage: "ownership" };
    try { return await prepareBinding(diagnostic, signal); }
    catch (error) {
      if (signal.aborted) throw signal.reason;
      if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number" &&
          Number.isInteger(error.code) && error.code > 0 && error.code <= 16) diagnostic.grpcCode = error.code;
      try { input.onPreparationFailure?.(diagnostic); } catch { /* Observational only. */ }
      throw error;
    }
  }
  async function prepareOnce(signal?: AbortSignal): Promise<TerminalResizePreparation> {
    signal?.throwIfAborted();
    // A new socket can arrive while the abandoned stream is still cancelling.
    while (preparing?.controller.signal.aborted) {
      await preparing.result.catch(() => {});
      signal?.throwIfAborted();
    }
    if (!preparing) {
      const controller = new AbortController();
      const attempt: Preparation = { controller, waiters: 0, settled: false, result: prepare(controller.signal).then(supported => {
        controller.signal.throwIfAborted();
        attempt.settled = true;
        return supported;
      }).catch(error => {
        preparing = undefined;
        throw error;
      }) };
      preparing = attempt;
    }
    const attempt = preparing;
    attempt.waiters++;
    // Other attachments share the same read-only preparation.
    const disconnected = () => {
      if (--attempt.waiters === 0 && !attempt.settled) attempt.controller.abort();
    };
    signal?.addEventListener("abort", disconnected, { once: true });
    if (signal?.aborted) disconnected();
    try {
      const supported = await attempt.result;
      signal?.throwIfAborted();
      return supported;
    } finally {
      signal?.removeEventListener("abort", disconnected);
      if (!signal?.aborted) attempt.waiters--;
    }
  }
  return {
    prepare: prepareOnce,
    recoverPending: async (signal?: AbortSignal) => state().terminalPty?.resize?.phase !== "pending" || await prepareOnce(signal),
    resize: async (cols: number, rows: number, sequence: number, authorize?: () => Promise<void>) => {
      if (!Number.isSafeInteger(cols) || cols < 2 || cols > 500 || !Number.isSafeInteger(rows) || rows < 2 || rows > 400
          || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid AX Session terminal dimensions or sequence");
      if (!pins || !state().terminalPty || state().terminalPty!.resize?.phase === "pending") throw new Error("AX Session terminal resize is not bound or is unconfirmed");
      try { await authorize?.(); } catch { throw Object.assign(new Error("Terminal geometry owner changed before resize intent"), { code: "AX_RESIZE_NOT_SENT" }); }
      await guard(); await wrapper();
      const cp = state(), terminal = cp.terminalPty!;
      const upload = planAxExecution(cp.execution.task, { executionId: `pty-${randomUUID()}`, workspace: `${cp.execution.directory}/pty`,
        cwd: "/workspace", command: ["/usr/local/bin/node", MODULE, "resize", JSON.stringify({ binding: terminal.binding, pins, cols, rows })],
        env: { HOME: "/workspace", PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" } });
      const pending = { ...terminal, resize: { phase: "pending" as const, execution: upload.execution, sequence, cols, rows } };
      // Planned only: uploading the sealed request issues no process, so a
      // failure here leaves no durable intent and input stays usable.
      await uploadAxExecution(input.guest, upload);
      // The geometry owner admitted this intent before persistence. Losing its
      // socket cannot strand an unsent intent; private Session ownership still
      // gates completion, and SessionManager independently gates the ACK.
      await guard();
      // Dispatching: the one-shot intent is durable before StartProcess and
      // survives a lost launch/readback/save reply. Recovery observes output
      // but cannot repeat the helper or send subsequent input.
      await input.save(pending);
      const started = await startAxExecution(input.guest, upload.execution, 15_000);
      const chunks: Buffer[] = []; let bytes = 0, stderr = 0;
      const result = await followAxExecution(input.guest, upload.execution, started.processId, { timeoutMs: 15_000, onOutput: (source, b) => {
        bytes += b.length; if (bytes > 4096) throw new Error("AX Session resize receipt is too large");
        if (source === "stderr") stderr += b.length; else chunks.push(b);
      } });
      const proof = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (result.exitCode !== 0 || stderr || proof.version !== 1 || proof.operation !== "resize"
          || proof.result?.cols !== cols || proof.result?.rows !== rows) throw new Error("AX Session terminal resize readback is unconfirmed");
      await guard(); await wrapper();
      await input.save({ ...pending, resize: { ...pending.resize, phase: "confirmed" } });
      await guard();
      return { cols, rows };
    },
  };
}
