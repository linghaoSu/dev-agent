import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, opendir, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ObserveBoundRetainedExec } from "@ci-agent/runner";

export const retainedExecOutputLimit = 3 * 1024 * 1024;
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const isFullId = (value: string) => /^[0-9a-f]{64}$/.test(value);

export interface RetainedExecBinding {
  taskId: string;
  originalOwner: string;
  containerId: string;
  imageId: string;
  execId: string;
  commandHash: string;
  workspacePath: string;
  headSha: string;
}

interface RetainedExecEngine {
  inspectContainer(id: string): Promise<{ Id: string; Image: string }>;
  inspectExec(id: string): Promise<{ ID: string; ContainerID: string; Running: boolean; ExitCode: number;
    ProcessConfig: { entrypoint: string; arguments: string[] } }>;
}
type ExecOutput = { stdout: Buffer; stderr: Buffer };
type ExecResult = ExecOutput & { exitCode: number };
type EncodedStream = { encoded: string; sha256: string };
interface StoredResult {
  version: 1 | 2;
  binding: RetainedExecBinding;
  exitCode: number;
  stdout: EncodedStream;
  stderr: EncodedStream;
}

export function retainedExecCommandHash(command: readonly string[]): string {
  return hash(JSON.stringify(command));
}

/** Forward the entire live stream. An overflow invalidates only the private
 * recovery copy, leaving the caller's normal stream and exit intact. */
export function captureRetainedExecOutput(
  forward: (source: "stdout" | "stderr", chunk: Buffer) => void | Promise<void>, limit = retainedExecOutputLimit,
) {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > retainedExecOutputLimit) throw new Error("Invalid retained exec output budget");
  const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let bytes = 0;
  return {
    observe(source: "stdout" | "stderr", chunk: Buffer) {
      if (bytes <= limit) {
        bytes += chunk.length;
        if (bytes <= limit) chunks[source].push(Buffer.from(chunk));
        else { chunks.stdout.length = 0; chunks.stderr.length = 0; }
      }
      return forward(source, chunk);
    },
    result(): ExecOutput | undefined {
      if (bytes > limit) return undefined;
      return { stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr) };
    },
  };
}

export function createRetainedExecReceipts(root: string, engine: RetainedExecEngine, limit = retainedExecOutputLimit, version: 1 | 2 = 1) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root ||
      !Number.isSafeInteger(limit) || limit <= 0 || limit > retainedExecOutputLimit) throw new Error("Invalid retained exec spool");
  const encodedLimit = Math.ceil(limit / 3) * 4 + 16_384;

  async function receiptFile(binding: RetainedExecBinding): Promise<string> {
    if (!isFullId(binding.execId) || !isFullId(binding.containerId) || !isFullId(binding.commandHash) ||
        !/^sha256:[0-9a-f]{64}$/.test(binding.imageId) || !/^[0-9a-f]{40}$/.test(binding.headSha) ||
        !binding.taskId || !binding.originalOwner || !path.isAbsolute(binding.workspacePath) ||
        root === binding.workspacePath || root.startsWith(`${binding.workspacePath}/`)) throw new Error("Invalid retained exec binding");
    await assertPrivateSpool();
    return path.join(root, `${binding.execId}.json`);
  }

  async function assertPrivateSpool() {
    const storage = await stat(root);
    if (await realpath(root) !== root || !storage.isDirectory() || storage.uid !== process.getuid?.() ||
        (storage.mode & 0o777) !== 0o700) throw new Error("Retained exec spool is not private");
  }

  async function readStoredResult(filename: string): Promise<StoredResult | undefined> {
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!file) return undefined;
    try {
      const entry = await file.stat();
      if (!entry.isFile() || entry.uid !== process.getuid?.() || (entry.mode & 0o777) !== 0o600 ||
          entry.size <= 0 || entry.size > encodedLimit) throw new Error("Retained exec receipt is unsafe or exceeded its read budget");
      const bytes = Buffer.alloc(entry.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== entry.size) throw new Error("Retained exec receipt changed while reading");
      return JSON.parse(bytes.subarray(0, offset).toString("utf8")) as StoredResult;
    } finally { await file.close(); }
  }

  async function inspectExit(binding: RetainedExecBinding): Promise<number | undefined> {
    const [container, execution] = await Promise.all([
      engine.inspectContainer(binding.containerId), engine.inspectExec(binding.execId),
    ]);
    if (container.Id !== binding.containerId || container.Image !== binding.imageId ||
        execution.ID !== binding.execId || execution.ContainerID !== binding.containerId ||
        retainedExecCommandHash([execution.ProcessConfig.entrypoint, ...execution.ProcessConfig.arguments]) !== binding.commandHash) {
      throw new Error("Retained exec Engine identity changed");
    }
    if (execution.Running !== false) return undefined;
    if (!Number.isInteger(execution.ExitCode) || execution.ExitCode < 0 || execution.ExitCode > 255) {
      throw new Error("Retained exec exit is unconfirmed");
    }
    return execution.ExitCode;
  }

  return {
    version,
    inspectExit,
    /** Only the trusted observer that received complete attached Engine output may publish. */
    async publish(binding: RetainedExecBinding, output: ExecOutput, observedExitCode?: number,
      redactor?: Parameters<ObserveBoundRetainedExec>[1]): Promise<void> {
      const filename = await receiptFile(binding);
      if (output.stdout.length + output.stderr.length > limit) throw new Error("Retained exec output exceeded its budget");
      const exitCode = await inspectExit(binding);
      if (exitCode === undefined) throw new Error("Retained exec is still running");
      if (observedExitCode !== undefined && exitCode !== observedExitCode) throw new Error("Retained exec exit proof changed");
      if (version === 2) {
        if (!redactor) throw new Error("Retained exec receipt requires its original redactor");
        // Only the full, inspected streams reach the redactor, and only its
        // output reaches a file. Version one is for the private raw fixtures.
        output = {
          stdout: Buffer.from(redactor.redact(output.stdout.toString("utf8"))),
          stderr: Buffer.from(redactor.redact(output.stderr.toString("utf8"))),
        };
        if (output.stdout.length + output.stderr.length > limit) return;
      }
      const encode = (bytes: Buffer): EncodedStream => ({ encoded: bytes.toString("base64"), sha256: hash(bytes) });
      const stored: StoredResult = { version, binding, exitCode, stdout: encode(output.stdout), stderr: encode(output.stderr) };
      const payload = JSON.stringify(stored);
      if (Buffer.byteLength(payload) > encodedLimit) throw new Error("Retained exec receipt exceeded its budget");
      const temporary = `${filename}.${randomUUID()}.partial`;
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(payload);
          await file.sync();
        } finally { await file.close(); }
        // link never replaces an existing receipt, even if two observers race.
        await link(temporary, filename);
        const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await directory.sync(); } finally { await directory.close(); }
      } finally { await unlink(temporary); }
    },

    /** A missing receipt is pending. Callers must not replay the original exec. */
    async read(binding: RetainedExecBinding, assertHeld: () => Promise<void>): Promise<ExecResult | undefined> {
      await assertHeld();
      const filename = await receiptFile(binding);
      const stored = await readStoredResult(filename);
      if (!stored) return undefined;
      if (stored?.version !== version || !isDeepStrictEqual(stored.binding, binding)) throw new Error("Retained exec receipt binding changed");
      const decode = (stream: EncodedStream) => {
        if (typeof stream?.encoded !== "string" || typeof stream.sha256 !== "string") throw new Error("Invalid retained exec output");
        const bytes = Buffer.from(stream.encoded, "base64");
        if (bytes.toString("base64") !== stream.encoded || hash(bytes) !== stream.sha256) throw new Error("Retained exec output hash changed");
        return bytes;
      };
      const stdout = decode(stored.stdout), stderr = decode(stored.stderr);
      if (stdout.length + stderr.length > limit) throw new Error("Retained exec output exceeded its read budget");
      const exitCode = await inspectExit(binding);
      if (exitCode === undefined || stored.exitCode !== exitCode) throw new Error("Retained exec exit proof changed");
      await assertHeld();
      return { stdout, stderr, exitCode };
    },
    async *sealedBindings(): AsyncGenerator<RetainedExecBinding> {
      await assertPrivateSpool();
      for await (const entry of await opendir(root)) {
        if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
        const stored = await readStoredResult(path.join(root, entry.name)).catch(() => undefined);
        if (stored?.version === version && typeof stored.binding?.taskId === "string" &&
            entry.name === `${stored.binding.execId}.json`) yield stored.binding;
      }
    },
    async remove(binding: RetainedExecBinding): Promise<void> {
      await unlink(await receiptFile(binding)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}

/** Capture the already attached Engine execution. The caller supplies only a
 * persisted binding, and the runner calls complete after EOF and exact inspect. */
export function observeRetainedExecReceipt(
  receipts: Pick<ReturnType<typeof createRetainedExecReceipts>, "publish" | "version">,
  resolveBinding: (identity: Parameters<ObserveBoundRetainedExec>[0]) => Promise<RetainedExecBinding | undefined>,
): ObserveBoundRetainedExec {
  const observe: ObserveBoundRetainedExec = (identity, redactor) => {
    if (receipts.version === 2 && !redactor) return undefined;
    const capture = captureRetainedExecOutput(() => {});
    return {
      observe: capture.observe,
      async complete(exitCode) {
        const output = capture.result();
        if (!output) return;
        const binding = await resolveBinding(identity);
        if (!binding || binding.taskId !== identity.taskId || binding.containerId !== identity.containerId ||
            binding.imageId !== identity.imageId || binding.execId !== identity.execId ||
            binding.commandHash !== identity.commandHash) throw new Error("Retained exec receipt binding changed");
        await receipts.publish(binding, output, exitCode, redactor);
      },
    };
  };
  return Object.assign(observe, { requiresOriginalRedactor: receipts.version === 2 });
}
