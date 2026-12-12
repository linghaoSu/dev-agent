import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import type { Terminal } from "@xterm/headless";
import { SESSION_TERMINAL_PROTOCOL, sessionWebSocketUrl } from "../../apps/web/src/session-terminal.ts";

const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require("@xterm/headless") as {
  Terminal: new (options: ConstructorParameters<typeof Terminal>[0]) => Terminal;
};
const WebSocket = require("ws") as new (url: string, protocol: string, options: object) => {
  protocol: string;
  send(value: string): void;
  close(): void;
  on(name: "message", listener: (data: Buffer) => void): void;
  on(name: "ping", listener: () => void): void;
  on(name: "close", listener: (code: number) => void): void;
  on(name: "error", listener: () => void): void;
};
const terminalReport = /^(?:\x1b\[[?>]?[0-9;]*(?:[cRu]|\$y)|\x1b\](?:10|11);rgb:[0-9a-f/]+(?:\x07|\x1b\\))$/iu;

/** Exercise the same authenticated WebSocket route and PTY byte stream as the console. */
export class NormalSessionProofTerminal {
  private readonly terminal = new HeadlessTerminal({ cols: 120, rows: 40, scrollback: 120, allowProposedApi: true });
  private readonly socket: InstanceType<typeof WebSocket>;
  private format = Promise.resolve();
  private ready = false;
  private error = false;
  pings = 0;
  closed?: number;
  warning?: { generation: string; sequence: number; closeAt: number | null };

  constructor(taskId: string, endpoint: URL, headers: { origin: string; cookie: string }, ca: Buffer, servername: string, replyToTerminalQueries = true) {
    const address = sessionWebSocketUrl(taskId, { host: endpoint.host, protocol: endpoint.protocol });
    this.socket = new WebSocket(address, SESSION_TERMINAL_PROTOCOL, { headers, ca, servername });
    this.socket.on("ping", () => { this.pings++; });
    this.socket.on("error", () => { this.error = true; });
    this.socket.on("close", code => { this.closed = code; });
    this.socket.on("message", bytes => {
      this.format = this.format.then(async () => {
        const packet = JSON.parse(bytes.toString("utf8")) as { type: string; data?: unknown; idleWarning?: typeof this.warning };
        if (packet.type === "ready") {
          assert.equal(this.socket.protocol, SESSION_TERMINAL_PROTOCOL);
          this.ready = true;
        } else if (packet.type === "data" && this.ready) {
          if (packet.idleWarning) this.warning = packet.idleWarning;
          else if (typeof packet.data === "string") await new Promise<void>(resolve => this.terminal.write(packet.data as string, resolve));
        } else throw new Error("Unexpected terminal protocol packet before ready");
      }).catch(() => { this.error = true; });
    });
    this.terminal.onData(data => { if (replyToTerminalQueries && this.ready && !this.closed && terminalReport.test(data)) this.input(data); });
  }

  async waitForReady(signal: AbortSignal) {
    while (!this.ready) {
      assert.equal(this.closed, undefined, "Terminal closed before ready");
      assert.equal(this.error, false, "Terminal transport failed");
      await delay(100, undefined, { signal });
    }
  }

  async waitForClose(code: number, signal: AbortSignal) {
    while (this.closed === undefined) await delay(100, undefined, { signal });
    assert.equal(this.closed, code);
  }

  input(data: string) {
    assert.ok(this.ready && !this.closed && !this.error, "Terminal input requires a live ready socket");
    this.socket.send(JSON.stringify({ type: "input", data }));
  }

  paste(text: string) {
    this.input(this.terminal.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
  }

  async visible() {
    await this.format;
    assert.equal(this.error, false, "Terminal transport failed");
    const buffer = this.terminal.buffer.active;
    return Array.from({ length: Math.min(buffer.length, 160) }, (_, index) =>
      buffer.getLine(Math.max(buffer.length - 160, 0) + index)?.translateToString(true) ?? "")
      .join(" ").replace(/\s+/gu, " ");
  }

  /** The fixture uses a short proxy read timeout and an already quiet observed Session. */
  async waitForWarningThroughProxy(proxyReadTimeoutMs: number, signal: AbortSignal) {
    const startedAt = performance.now();
    const pingsBefore = this.pings;
    for (;;) {
      assert.equal(this.closed, undefined, "The proxy closed an otherwise idle terminal");
      assert.equal(this.error, false, "The idle terminal transport failed");
      const warning = this.warning;
      if (performance.now() - startedAt > proxyReadTimeoutMs && warning?.closeAt && this.pings > pingsBefore) return warning;
      await delay(100, undefined, { signal });
    }
  }

  async waitForWarningReset(previous: NonNullable<NormalSessionProofTerminal["warning"]>, signal: AbortSignal) {
    for (;;) {
      assert.equal(this.closed, undefined, "Terminal closed while applying accepted input");
      assert.equal(this.error, false, "The terminal transport failed");
      const warning = this.warning;
      if (warning?.generation === previous.generation && warning.sequence > previous.sequence && warning.closeAt === null) return;
      await delay(100, undefined, { signal });
    }
  }

  dispose() {
    this.socket.close();
    this.terminal.dispose();
  }
}
