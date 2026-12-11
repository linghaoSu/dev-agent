import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import type { InteractiveProcessHandle } from "@ci-agent/runner";
import type { SessionActorChannel } from "./session-actor-channel.ts";
import type { SessionIdleView } from "./session-idle.ts";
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
}

export class SubstrateSessionProcess extends EventEmitter implements InteractiveProcessHandle {
  private readonly lifetime = new AbortController();
  private running = false;
  private stopping?: Promise<void>;
  private readonly decoder = new StringDecoder("utf8");
  private offset = 0;
  private warned = false;
  writeUserInput: NonNullable<InteractiveProcessHandle["writeUserInput"]>;

  constructor(private readonly options: NativeSessionProcessOptions) {
    super();
    const { store, channel, owner } = options;
    this.writeUserInput = createSubstrateSessionInput({
      queueLimitBytes: 64 * 1024,
      acceptInput: () => store.acceptInput(owner),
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
    const lost = () => {
      if (signal.aborted) return;
      this.lifetime.abort();
      channel.close();
      this.emit("transportError");
    };
    void this.stream().catch(lost);
    void monitorSubstrateSessionIdle({ store, owner, generation, signal,
      readActivity: pollSignal => channel.activity(pollSignal),
      publish: (view: SessionIdleView) => this.publishIdle(view),
      prepareIdleClose: () => this.options.reserveTeardown(),
      finishIdleClose: () => this.terminate(),
    }).catch(lost);
  }

  private publishIdle(view: SessionIdleView): void {
    if (view.phase === "warning") {
      this.warned = true;
      const minutes = Math.max(0, Math.ceil((view.closeAt - Date.now()) / 60_000));
      this.emit("data", minutes > 0
        ? `\r\n终端已空闲 15 分钟，将在 ${minutes} 分钟内自动关闭。继续输入可保持会话。\r\n`
        : "\r\n终端已达到空闲时限，正在确认是否关闭。继续输入可保持会话。\r\n");
    } else if (this.warned) {
      this.warned = false;
      this.emit("data", "\r\n本次自动关闭已取消。\r\n");
    }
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
