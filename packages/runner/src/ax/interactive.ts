import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import type { InteractiveProcessHandle, TerminalResizePreparation } from "../agent-runner.ts";
import type { AxTaskRef } from "./client.ts";
import type { AxGuestClient, AxOutputOffsets, AxProcess } from "./guest.ts";

export type AxInteractiveGuest = Pick<AxGuestClient, "followProcess" | "writeProcessInput" | "stopProcess">;
type QueuedInput = { input: string | Buffer; wheel?: boolean; plain: boolean };
type QueuedResize = { resize: true; cols: number; rows: number; authorize?: () => Promise<void>;
  resolve: (size: { cols: number; rows: number }) => void; reject: (error: unknown) => void };
type QueuedOperation = QueuedInput | QueuedResize;
const sgrWheel = "\\u001b\\[<(?:64|65|68|69|72|73|76|77|80|81|84|85|88|89|92|93);\\d+;\\d+M";
const wheelRun = new RegExp(`^(?:${sgrWheel})*(?:\\u001b(?:\\[(?:<\\d*(?:;\\d*){0,2})?)?)?$`);
const inputSample = (input: string | Buffer): string => typeof input === "string" ? input : input.toString("latin1");

/** Attaches only to a known, persisted remote process identity; never launches or replays a command. */
export class AxInteractiveProcess extends EventEmitter implements InteractiveProcessHandle {
  private readonly decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  private readonly abort = new AbortController();
  private offsets: AxOutputOffsets;
  private inputs: Promise<void> = Promise.resolve();
  private queuedInputs?: QueuedOperation[];
  private inputContext: "plain" | "paste" | "osc" | "string" = "plain";
  private inputContextTail = "";
  private inputFailed = false;
  private finished = false;
  private termination?: Promise<void>;
  private closing?: Promise<void>;
  private following = false;
  private follow?: Promise<void>;
  private detaching = false;
  private detachment?: Promise<void>;
  private observerStopped = false;

  constructor(
    private readonly guest: AxInteractiveGuest,
    private readonly task: AxTaskRef,
    private readonly processId: string,
    private readonly options: { followTimeoutMs: number; offsets?: AxOutputOffsets; cleanup?: () => Promise<void>;
      signal?: AbortSignal; initialTerminalModes?: string; onConfirmedExit?: (process: AxProcess) => Promise<void>;
      onDetachStart?: () => void; onDetachDrain?: () => Promise<void>;
      inputBlocked?: boolean; prepareTerminalResize?: (signal?: AbortSignal) => Promise<TerminalResizePreparation>;
      readTerminalSize?: () => { cols: number; rows: number } | undefined;
      resize?: (cols: number, rows: number, authorize?: () => Promise<void>) => Promise<{ cols: number; rows: number }> },
  ) {
    super();
    if (!Number.isSafeInteger(options.followTimeoutMs) || options.followTimeoutMs <= 0) throw new Error("AX interactive follow timeout must be positive");
    this.offsets = { ...options.offsets ?? { stdout: 0, stderr: 0 } };
    this.inputFailed = options.inputBlocked ?? false;
    // Caller must install session redaction and lifecycle listeners first.
  }

  /** Explicit attach/reconnect; a disconnected stream does not prove process exit. */
  attach(): void {
    if (this.finished || this.following || this.detaching) return;
    this.following = true;
    this.follow = this.guest.followProcess(this.task, this.processId, {
      timeoutMs: this.options.followTimeoutMs,
      offsets: { ...this.offsets }, signal: this.options.signal ? AbortSignal.any([this.abort.signal, this.options.signal]) : this.abort.signal,
      onOutput: (source, data, offsets) => {
        this.offsets = { ...offsets };
        const text = this.decoders[source].write(data);
        if (text) this.emit("data", text);
      },
    }).then(({ process }) => {
      if (!this.detaching) return this.finish(process);
    }).catch((error) => {
      if (!this.finished && !this.detaching) this.emit("transportError", error);
      // Keep the session and write ownership held until an exit receipt exists.
    }).finally(() => { this.following = false; });
  }

  write(input: string | Buffer, options?: { kind: "wheel" }): void {
    if (this.finished || this.detaching || this.closing || this.termination || this.inputFailed || this.options.signal?.aborted) throw new Error("AX interactive input is closed or unconfirmed");
    // Latin1 preserves each byte for ASCII-only classification; forward the original input.
    const sample = inputSample(input);
    if (options?.kind === "wheel" && !/^\u001b(?:\[|O)[AB]$/.test(sample)) throw new Error("AX interactive wheel input must be a single up/down arrow");
    const inputEntry = { input, wheel: options?.kind === "wheel", plain: this.inputContext === "plain" };
    this.trackInputContext(sample);
    this.enqueue(inputEntry);
  }

  readFixedTerminalSize(): { cols: number; rows: number } | undefined {
    this.assertInputOpen();
    if (this.queuedInputs) throw new Error("AX interactive input has an unconfirmed operation");
    return this.options.readTerminalSize?.();
  }

  async prepareTerminalResize(signal?: AbortSignal): Promise<TerminalResizePreparation> {
    this.assertInputOpen();
    return this.options.prepareTerminalResize ? this.options.prepareTerminalResize(signal) : false;
  }

  resize(cols: number, rows: number, authorize?: () => Promise<void>): Promise<{ cols: number; rows: number }> {
    this.assertInputOpen();
    if (!this.options.resize || !Number.isSafeInteger(cols) || cols < 2 || cols > 500 ||
        !Number.isSafeInteger(rows) || rows < 2 || rows > 400) throw new Error("AX terminal resize is unsupported or invalid");
    return new Promise((resolve, reject) => this.enqueue({ resize: true, cols, rows, authorize, resolve, reject }));
  }

  private assertInputOpen(): void {
    if (this.finished || this.detaching || this.closing || this.termination || this.inputFailed || this.options.signal?.aborted)
      throw new Error("AX interactive input is closed or unconfirmed");
  }

  private enqueue(operation: QueuedOperation): void {
    if (this.queuedInputs) { this.queuedInputs.push(operation); return; }
    const queued: QueuedOperation[] = this.queuedInputs = [operation];
    this.inputs = this.inputs.then(async () => {
      try {
        while (queued.length) {
          if (this.finished || this.detaching || this.closing || this.termination || this.inputFailed || this.options.signal?.aborted) {
            this.rejectQueued(queued); return;
          }
          // Keep the remaining queue mutable while a confirmed write is in flight.
          const compact = this.compactOperations(queued);
          queued.length = 0;
          for (const entry of compact) queued.push(entry);
          const entry = queued.shift()!;
          // Each write waits for byte confirmation. Never retry a lost input reply.
          if ("resize" in entry) {
            try { entry.resolve(await this.options.resize!(entry.cols, entry.rows, entry.authorize)); }
            catch (error) {
              entry.reject(error);
              // A replaced observer can discard an unsent operation only when
              // the coordinator proves no intent/native command was submitted.
              if (!(error && typeof error === "object" && "code" in error && error.code === "AX_RESIZE_NOT_SENT")) throw error;
            }
          } else await this.guest.writeProcessInput(this.task, this.processId, entry.input);
        }
      } catch (error) {
        this.inputFailed = true;
        this.rejectQueued(queued);
        this.queuedInputs = undefined;
        this.emit("transportError", error);
      } finally {
        if (this.queuedInputs === queued) this.queuedInputs = undefined;
      }
    });
  }

  private rejectQueued(queued: QueuedOperation[]): void {
    for (const entry of queued.splice(0)) if ("resize" in entry) entry.reject(new Error("AX interactive input is closed or unconfirmed"));
  }

  private compactOperations(queued: QueuedOperation[]): QueuedOperation[] {
    const result: QueuedOperation[] = []; let input: QueuedInput[] = [];
    for (const entry of queued) {
      if ("resize" in entry) { result.push(...this.compactInputs(input), entry); input = []; }
      else input.push(entry);
    }
    return [...result, ...this.compactInputs(input)];
  }

  /** Inspect only unsent chunks. Unknown/mixed chunks stay intact; no input waits for a later chunk. */
  private compactInputs(queued: QueuedInput[]): QueuedInput[] {
    const result: QueuedInput[] = [];
    let run: QueuedInput[] = [], sample = "";
    const append = (entry: QueuedInput): void => {
      if (entry.wheel && result.at(-1)?.wheel) result[result.length - 1] = entry;
      else result.push(entry);
    };
    const flushRun = (): void => {
      const matches = [...sample.matchAll(new RegExp(sgrWheel, "g"))];
      const last = matches.at(-1);
      if (last) {
        const original = [...run].reverse().find(entry => inputSample(entry.input) === last[0]);
        append({ input: original?.input ?? Buffer.from(last[0], "latin1"), wheel: true, plain: true });
        const tail = sample.slice(last.index! + last[0].length);
        if (tail) append({ input: Buffer.from(tail, "latin1"), plain: true });
      } else for (const entry of run) append({ input: entry.input, plain: entry.plain });
      run = []; sample = "";
    };
    for (const entry of queued) {
      const text = inputSample(entry.input), plain = entry.plain;
      if (plain && text && !entry.wheel && wheelRun.test(sample + text)) {
        run.push(entry); sample += text;
        if (sample.endsWith("M")) flushRun();
      } else {
        flushRun();
        if (plain && text && !entry.wheel && wheelRun.test(text)) {
          run = [entry]; sample = text;
          if (sample.endsWith("M")) flushRun();
        }
        else append({ input: entry.input, wheel: plain && entry.wheel, plain });
      }
    }
    flushRun();
    return result;
  }

  /** Retain only enough context to keep split bracketed paste and control strings opaque. */
  private trackInputContext(sample: string): void {
    const text = this.inputContextTail + sample, previousLength = this.inputContextTail.length;
    for (const match of text.matchAll(/\u001b(?:\[(200|201)~|(\]|P|X|\^|_)|\\)|\u0007/g)) {
      if (match.index! + match[0].length <= previousLength) continue;
      if (this.inputContext === "osc" || this.inputContext === "string") {
        if (match[0] === "\u001b\\" || (this.inputContext === "osc" && match[0] === "\u0007")) this.inputContext = "plain";
      } else if (this.inputContext === "paste") {
        if (match[1] === "201") this.inputContext = "plain";
      } else if (match[1] === "200") this.inputContext = "paste";
      else if (match[2]) this.inputContext = match[2] === "]" ? "osc" : "string";
    }
    this.inputContextTail = text.slice(-5);
  }

  terminate(): Promise<void> {
    return this.termination ??= this.guest.stopProcess(this.task, this.processId).then((process) => this.finish(process)).catch((error) => {
      if (!this.finished) this.emit("transportError", error);
      throw error;
    });
  }

  /** Stop only this observer. No Stop RPC, exit inference, cleanup or input replay. */
  detach(): Promise<void> {
    if (this.detachment) return this.detachment;
    this.detaching = true;
    if (this.queuedInputs) this.rejectQueued(this.queuedInputs);
    this.queuedInputs = undefined;
    const finishing = this.closing ?? this.termination;
    return this.detachment = (async () => {
      // A normal close already admitted before detach still needs its owner
      // heartbeat while archiving/cleanup settles. Do not shorten that lease.
      if (!finishing) this.stopObserver();
      this.abort.abort(new Error("AX interactive observer detached"));
      if (finishing) {
        await Promise.allSettled([finishing]);
        this.stopObserver();
      }
      // Already sent requests must settle; unsent queued inputs are fenced above.
      await Promise.allSettled([this.follow, this.inputs, this.closing, this.termination]);
      await this.options.onDetachDrain?.();
    })();
  }

  getOutputOffsets(): AxOutputOffsets { return { ...this.offsets }; }
  getInitialTerminalModes(): string { return this.options.initialTerminalModes ?? ""; }

  private stopObserver(): void {
    if (this.observerStopped) return;
    this.observerStopped = true;
    this.options.onDetachStart?.();
  }

  private async finish(process: AxProcess): Promise<void> {
    if (process.processId !== this.processId || process.state !== "PROCESS_STATE_EXITED") {
      throw new Error("AX interactive exit receipt is unconfirmed");
    }
    if (this.closing) return this.closing;
    return this.closing = (async () => {
      // A sent resize may still own a held PTY FD and its durable intent. Drain
      // it before confirming exit or releasing any Session retention fence.
      // Follow/termination themselves include finish, so only await input IO.
      await this.inputs;
      // Durable exit/ownership checks precede close and cleanup. A Guest receipt alone
      // cannot release a Session whose private execution result is still unknown.
      await this.options.onConfirmedExit?.(process);
      this.finished = true;
      this.abort.abort();
      for (const decoder of Object.values(this.decoders)) {
        const text = decoder.end();
        if (text) this.emit("data", text);
      }
      try { await this.options.cleanup?.(); }
      catch (error) { this.emit("cleanupError", error); }
      finally {
        // Keep the normal cleanup lease above, then drain every local request
        // before close lets SessionManager forget this handle. Follow and
        // termination include finish itself, so awaiting them here would deadlock.
        this.stopObserver();
        await this.options.onDetachDrain?.();
        this.emit("close", process.exitCode);
      }
    })();
  }
}
