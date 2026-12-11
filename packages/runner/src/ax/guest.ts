import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";

import { axChannelSettings, validateAxTaskRef, type AxClientOptions, type AxTaskRef } from "./client.ts";
import { unaryRpc } from "../transport/grpc.ts";

export interface AxProcess {
  processId: string;
  state: "PROCESS_STATE_RUNNING" | "PROCESS_STATE_EXITED";
  exitCode: number;
  /** Native launch metadata; absence cannot authorize Session recovery. */
  command?: string[];
  pid?: number;
}

interface ProcessOutput {
  output: "stdout" | "stderr" | "exit";
  stdout?: Buffer;
  stderr?: Buffer;
  exit?: AxProcess;
}

export interface AxOutputOffsets {
  stdout: number;
  stderr: number;
}

/** The Router's crash report is diagnostic and does not establish an exit. */
export function isAxGuestActorCrashReport(error: unknown, ref: AxTaskRef): boolean {
  if (typeof error !== "object" || error === null || !("code" in error) || error.code !== grpc.status.UNAVAILABLE ||
      !("details" in error) || typeof error.details !== "string") return false;
  const actor = `${ref.atespace}/${ref.name}`;
  const detail = `AssignWorker prerequisite not met for Actor: ${actor} (got: ACTOR_STATE_CRASHED, want ACTOR_STATE_SUSPENDED or ACTOR_STATE_PAUSED)`;
  return error.details.trim() === detail || error.details.trim() === `actor ${actor} unavailable: ${detail}`;
}

export function loadAxGuestServiceDefinition(name: "ProcessService" | "FileSystemService" = "ProcessService"): grpc.ServiceDefinition {
  const definitions = loadSync(fileURLToPath(new URL("./guest.proto", import.meta.url)), {
    defaults: true, longs: String, enums: String, oneofs: true,
  });
  return definitions[`ateenv.v1alpha.${name}`] as grpc.ServiceDefinition;
}

/** Guest process calls use the router, not an individual worker's transient IP. */
export class AxGuestClient {
  private readonly service = loadAxGuestServiceDefinition();
  private readonly client: grpc.Client;
  private readonly fileService = loadAxGuestServiceDefinition("FileSystemService");
  private readonly fileClient: grpc.Client;
  private readonly timeoutMs: number;

  constructor(options: AxClientOptions) {
    if (!options.address.trim()) throw new Error("AX guest router address is required");
    this.timeoutMs = options.rpcTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("AX rpcTimeoutMs must be a positive integer");
    }
    // `ate-target-actor` only routes. Authorization is the channel identity the
    // router verifies (client certificate), or a deployment's network isolation.
    const channel = axChannelSettings(options);
    const Client = grpc.makeGenericClientConstructor(this.service, "ProcessService");
    this.client = new Client(options.address, channel.credentials, channel.channelOptions);
    const Files = grpc.makeGenericClientConstructor(this.fileService, "FileSystemService");
    this.fileClient = new Files(options.address, channel.credentials, channel.channelOptions);
  }

  close(): void {
    this.client.close();
    this.fileClient.close();
  }

  /** Private prompt/config files travel over the guest channel, not AX manifests. */
  async writeFile(task: AxTaskRef, path: string, content: Buffer | string, signal?: AbortSignal): Promise<void> {
    validateFilePath(path);
    signal?.throwIfAborted();
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const method = this.fileService.WriteFile!;
    let resolveReply!: (bytes: string) => void;
    let rejectReply!: (error: unknown) => void;
    const reply = new Promise<string>((resolve, reject) => { resolveReply = resolve; rejectReply = reject; });
    const stream = this.fileClient.makeClientStreamRequest(
      method.path, method.requestSerialize, method.responseDeserialize,
      routingMetadata(task), { deadline: Date.now() + this.timeoutMs },
      (error, response: { bytesWritten: string } | undefined) => {
        if (error) rejectReply(error);
        else resolveReply(response!.bytesWritten);
      },
    );
    function* chunks() {
      // Bound each RPC frame; pipeline supplies backpressure for larger files.
      yield { path, mode: 0o600, chunk: data.subarray(0, 64 * 1024) };
      for (let offset = 64 * 1024; offset < data.length; offset += 64 * 1024) {
        yield { chunk: data.subarray(offset, offset + 64 * 1024) };
      }
    }
    try {
      const [, bytes] = await Promise.all([pipeline(Readable.from(chunks()), stream, { signal }), reply]);
      if (Number(bytes) !== data.length) throw new Error("AX guest did not confirm the complete file write");
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      stream.cancel();
    }
  }

  async *readFile(task: AxTaskRef, path: string, signal?: AbortSignal, timeoutMs = this.timeoutMs): AsyncGenerator<Buffer> {
    validateFilePath(path);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX file read timeout must be positive");
    signal?.throwIfAborted();
    const method = this.fileService.ReadFile!;
    const stream = this.fileClient.makeServerStreamRequest(
      method.path, method.requestSerialize, method.responseDeserialize, { path },
      routingMetadata(task), { deadline: Date.now() + timeoutMs },
    );
    const cancel = () => stream.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      for await (const message of stream) {
        signal?.throwIfAborted();
        yield (message as { chunk: Buffer }).chunk;
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      stream.cancel();
    }
  }

  /** No retry: an uncertain StartProcess may already have performed writes. */
  async startProcess(
    task: AxTaskRef,
    request: { command: string[]; cwd: string; env?: Record<string, string>; timeoutMs: number; stdin?: boolean },
    signal?: AbortSignal,
  ): Promise<AxProcess> {
    if (!request.command.length || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0) {
      throw new Error("AX process command and positive timeoutMs are required");
    }
    const result = await this.unary<AxProcess>(task, "StartProcess", {
      command: request.command, cwd: request.cwd, env: request.env,
      // Batch prompts remain file-based. Only an explicit interactive launch opens stdin.
      stdin: request.stdin ?? false,
      timeout: { seconds: Math.floor(request.timeoutMs / 1_000), nanos: (request.timeoutMs % 1_000) * 1_000_000 },
    }, signal);
    if (!result.processId) throw new Error("AX guest returned no process identity");
    return result;
  }

  getProcess(task: AxTaskRef, processId: string, signal?: AbortSignal): Promise<AxProcess> {
    validateProcessId(processId);
    return this.unary(task, "GetProcess", { processId }, signal);
  }

  /** No retry: a missing reply cannot prove that input was not delivered. */
  async writeProcessInput(
    task: AxTaskRef, processId: string, input: Buffer | string,
    options: { close?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    validateProcessId(processId);
    options.signal?.throwIfAborted();
    const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const method = this.service.WriteProcessInput!;
    let resolveReply!: (bytes: string) => void;
    let rejectReply!: (error: unknown) => void;
    const reply = new Promise<string>((resolve, reject) => { resolveReply = resolve; rejectReply = reject; });
    const stream = this.client.makeClientStreamRequest(
      method.path, method.requestSerialize, method.responseDeserialize,
      routingMetadata(task), { deadline: Date.now() + this.timeoutMs },
      (error, response: { bytesWritten: string } | undefined) => {
        if (error) rejectReply(error);
        else resolveReply(response!.bytesWritten);
      },
    );
    function* chunks() {
      // Send one frame even for an empty input so EOF can be delivered.
      for (let offset = 0; offset < data.length || offset === 0; offset += 64 * 1024) {
        const end = Math.min(offset + 64 * 1024, data.length);
        yield { processId: offset === 0 ? processId : "", data: data.subarray(offset, end),
          close: options.close === true && end === data.length };
      }
    }
    try {
      const [, bytes] = await Promise.all([pipeline(Readable.from(chunks()), stream, { signal: options.signal }), reply]);
      if (Number(bytes) !== data.length) throw new Error("AX guest did not confirm the complete process input write");
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw error;
    } finally {
      stream.cancel();
    }
  }

  /** Detaching a stream only detaches; process cancellation is a separate RPC. */
  async followProcess(
    task: AxTaskRef,
    processId: string,
    options: {
      timeoutMs: number;
      offsets?: AxOutputOffsets;
      signal?: AbortSignal;
      onOutput?: (source: "stdout" | "stderr", data: Buffer, offsets: AxOutputOffsets) => void | Promise<void>;
    },
  ): Promise<{ process: AxProcess; offsets: AxOutputOffsets }> {
    validateProcessId(processId);
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new Error("AX output timeoutMs must be a positive integer");
    }
    const offsets = { stdout: options.offsets?.stdout ?? 0, stderr: options.offsets?.stderr ?? 0 };
    if (Object.values(offsets).some((offset) => !Number.isSafeInteger(offset) || offset < 0)) {
      throw new Error("AX output offsets must be non-negative safe integers");
    }
    options.signal?.throwIfAborted();
    const method = this.service.StreamProcessOutput!;
    const stream = this.client.makeServerStreamRequest(
      method.path, method.requestSerialize, method.responseDeserialize,
      { processId, stdoutOffset: String(offsets.stdout), stderrOffset: String(offsets.stderr), follow: true },
      routingMetadata(task), { deadline: Date.now() + options.timeoutMs },
    );
    const cancel = () => stream.cancel();
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    try {
      for await (const raw of stream) {
        options.signal?.throwIfAborted();
        const message = raw as ProcessOutput;
        if (message.output === "exit") {
          if (message.exit?.processId !== processId || message.exit.state !== "PROCESS_STATE_EXITED") {
            throw new Error("AX guest returned an invalid process exit receipt");
          }
          return { process: message.exit, offsets };
        }
        const source = message.output;
        if (source !== "stdout" && source !== "stderr") throw new Error("AX guest returned an invalid output frame");
        const data = message[source]!;
        const next = { ...offsets, [source]: offsets[source] + data.length };
        await options.onOutput?.(source, data, next);
        offsets[source] = next[source];
      }
      throw new Error("AX process output ended without an exit receipt; execution is unconfirmed");
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      stream.cancel();
    }
  }

  /** Signal delivery is not proof of termination; wait for the exit receipt. */
  async stopProcess(task: AxTaskRef, processId: string, graceMs = 2_000): Promise<AxProcess> {
    validateProcessId(processId);
    if (!Number.isSafeInteger(graceMs) || graceMs <= 0) throw new Error("AX stop graceMs must be positive");
    const current = await this.getProcess(task, processId);
    if (current.state === "PROCESS_STATE_EXITED") return current;
    const exitedBeforeTerm = await this.signalForStop(task, processId, "SIGNAL_TERM");
    if (exitedBeforeTerm) return exitedBeforeTerm;
    try {
      return (await this.followProcess(task, processId, { timeoutMs: graceMs })).process;
    } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === grpc.status.DEADLINE_EXCEEDED)) {
        throw error;
      }
    }
    const exitedBeforeKill = await this.signalForStop(task, processId, "SIGNAL_KILL");
    return exitedBeforeKill ?? (await this.followProcess(task, processId, { timeoutMs: graceMs })).process;
  }

  private async signalForStop(task: AxTaskRef, processId: string, signal: "SIGNAL_TERM" | "SIGNAL_KILL"): Promise<AxProcess | undefined> {
    try {
      await this.unary(task, "SignalProcess", { processId, signal });
      return undefined;
    } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === grpc.status.FAILED_PRECONDITION)) throw error;
      // The process may exit while the stop signal is in flight. Only the
      // same Guest process's exit observation can resolve that rejection.
      const current = await this.getProcess(task, processId).catch(() => undefined);
      if (current?.processId === processId && current.state === "PROCESS_STATE_EXITED") return current;
      throw error;
    }
  }

  private unary<T>(task: AxTaskRef, method: string, request: unknown, signal?: AbortSignal): Promise<T> {
    return unaryRpc(this.client, this.service[method]!, request, {
      timeoutMs: this.timeoutMs, metadata: routingMetadata(task), signal,
    });
  }
}

function routingMetadata(task: AxTaskRef): grpc.Metadata {
  validateAxTaskRef(task);
  const metadata = new grpc.Metadata();
  metadata.set("ate-target-actor", `${task.atespace}/${task.name}`);
  return metadata;
}

function validateProcessId(processId: string): void {
  if (!processId || processId.includes("\0")) throw new Error("AX guest process identity is required");
}

function validateFilePath(path: string): void {
  if (!path || path.includes("\0")) throw new Error("AX guest file path is required");
}
