import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import type { InteractiveProcessHandle } from "@ci-agent/runner";
import type { SessionActorChannel } from "./session-actor-channel.ts";
import type { SessionIdleObservation, SessionIdleView } from "./session-idle.ts";
import { monitorSubstrateSessionIdle } from "./session-idle-monitor.ts";
import type { SubstrateIdleOwner, SubstrateSessionIdleStore } from "./session-idle-store.ts";
import { createSubstrateSessionInput } from "./session-terminal-input.ts";

type Store = Pick<SubstrateSessionIdleStore, "claim" | "observe" | "closeWhenIdle" | "view" | "invalidate" | "acceptInput">;
type Channel = Pick<SessionActorChannel, "output" | "input" | "activity" | "resize" | "stop" | "close">;

interface NativeSessionProcessOptions {
  store: Store;
  channel: Channel;
  owner: SubstrateIdleOwner;
  generation: string;
  /** Launch verifies the binding against the Actor record before it publishes the process. */
  checkpointAndSuspend(signal: AbortSignal): Promise<void>;
  reserveTeardown(): Promise<boolean>;
  suspendDetached?(process: SubstrateSessionProcess, activity: SessionIdleObservation, leaseMs: number): Promise<boolean>;
}

export class SubstrateSessionProcess extends EventEmitter implements InteractiveProcessHandle {
  private readonly lifetime = new AbortController();
  private running = false;
  private stopping?: Promise<void>;
  private readonly decoder = new StringDecoder("utf8");
  private offset = 0;
  private idleCloseAt: number | null = null;
  private idleSequence = 0;
  private inputRevision = 0;
  writeUserInput: NonNullable<InteractiveProcessHandle["writeUserInput"]>;

  constructor(private readonly options: NativeSessionProcessOptions) {
    super();
    const { store, channel, owner } = options;
    this.writeUserInput = createSubstrateSessionInput({
      queueLimitBytes: 64 * 1024,
      acceptInput: async () => {
        const revision = await store.acceptInput(owner);
        if (revision !== undefined) {
          this.inputRevision = revision;
          this.setIdleWarning(null);
        }
        return revision;
      },
      deliver: async (data, revision) => {
        await channel.input(revision, Buffer.from(data), this.lifetime.signal);
      },
    });
  }

  /** Browser scrolling does not write to the native stdin. */
  write(_input: string | Buffer): void {}

  async prepareTerminalResize(signal?: AbortSignal): Promise<boolean> {
    return !signal?.aborted && !this.lifetime.signal.aborted;
  }

  async resize(cols: number, rows: number, authorize?: () => Promise<void>) {
    await authorize?.();
    return this.options.channel.resize(cols, rows, this.lifetime.signal);
  }

  resumeOutput(): void {
    if (this.running || this.lifetime.signal.aborted) return;
    this.running = true;
    const { owner, store, generation, channel } = this.options;
    const signal = this.lifetime.signal;
    const lost = (category: "terminal_output" | "idle_monitor") => {
      if (signal.aborted) return;
      this.lifetime.abort();
      channel.close();
      this.emit("transportError", category);
    };
    void this.stream().catch(() => lost("terminal_output"));
    void monitorSubstrateSessionIdle({ store, owner, generation, signal,
      readActivity: pollSignal => channel.activity(pollSignal),
      publish: (view: SessionIdleView, revision) => {
        if (revision === undefined || revision >= this.inputRevision) {
          this.setIdleWarning(view.phase === "warning" ? view.closeAt : null);
        }
      },
      suspendDetached: async (activity, leaseMs) => !signal.aborted &&
        await this.options.suspendDetached?.(this, activity, leaseMs) === true,
      prepareIdleClose: () => this.options.reserveTeardown(),
      finishIdleClose: () => this.terminate(),
    }).catch(() => lost("idle_monitor"));
  }

  getIdleWarning() {
    return { generation: this.options.generation, sequence: this.idleSequence, closeAt: this.idleCloseAt };
  }

  private setIdleWarning(closeAt: number | null) {
    if (this.idleCloseAt === closeAt) return;
    this.idleCloseAt = closeAt;
    this.idleSequence++;
    this.emit("idleWarning");
  }

  private async stream(): Promise<void> {
    const signal = this.lifetime.signal;
    while (!signal.aborted) {
      const page = await this.options.channel.output(this.offset, signal);
      signal.throwIfAborted();
      for (const chunk of page.chunks) this.emit("data", this.decoder.write(chunk));
      this.offset = page.offset;
      if (page.exited) {
        const remainder = this.decoder.end();
        if (remainder) this.emit("data", remainder);
        await this.terminate();
        return;
      }
      if (!page.chunks.length) await delay(150, undefined, { signal });
    }
  }

  terminate(): Promise<void> {
    this.lifetime.abort();
    this.stopping ??= this.finish().catch(error => { this.emit("cleanupError", error); throw error; });
    return this.stopping;
  }

  /** Server restart can release the observer without stopping the Actor. */
  async detach(): Promise<void> {
    this.lifetime.abort();
    this.options.channel.close();
  }

  private async finish(): Promise<void> {
    const signal = AbortSignal.timeout(90_000);
    try {
      await this.options.channel.stop(signal);
      await this.options.checkpointAndSuspend(signal);
      this.emit("close");
    } finally { this.options.channel.close(); }
  }
}
