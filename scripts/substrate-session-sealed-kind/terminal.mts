import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { Terminal } from "@xterm/headless";
import type { SessionActorChannel } from "../../apps/server/src/runtime/substrate/session-actor-channel.ts";

const { Terminal: HeadlessTerminal } = createRequire(import.meta.url)("@xterm/headless") as {
  Terminal: new (options: ConstructorParameters<typeof Terminal>[0]) => Terminal;
};
const terminalReport = /^(?:\x1b\[[?>]?[0-9;]*(?:[cRu]|\$y)|\x1b\](?:10|11);rgb:[0-9a-f/]+(?:\x07|\x1b\\))$/iu;

/** Use the browser terminal's xterm parser for the isolated terminal fixture. */
export class ProofTerminal {
  private readonly emulator = new HeadlessTerminal({ cols: 120, rows: 40, scrollback: 120, allowProposedApi: true });
  private readonly reports: string[] = [];
  private revision = 0;
  private offset = 0;
  reportCount = 0;

  constructor(private readonly channel: SessionActorChannel) {
    this.emulator.onData(data => { if (terminalReport.test(data)) this.reports.push(data); });
  }

  get acceptedRevision() { return this.revision; }
  get bytesRead() { return this.offset; }

  async input(data: string, signal: AbortSignal) {
    const revision = this.revision + 1;
    const accepted = await this.channel.input(revision, Buffer.from(data), signal);
    assert.equal(accepted.inputRevision, revision);
    this.revision = revision;
  }

  paste(text: string, signal: AbortSignal) {
    const input = this.emulator.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text;
    return this.input(input, signal);
  }

  async poll(signal: AbortSignal) {
    const page = await this.channel.output(this.offset, signal);
    this.offset = page.offset;
    for (const chunk of page.chunks) await new Promise<void>(resolve => this.emulator.write(chunk, resolve));
    if (this.reports.length) {
      this.reportCount += this.reports.length;
      await this.input(this.reports.splice(0).join(""), signal);
    }
    const buffer = this.emulator.buffer.active;
    const lines = Array.from({ length: Math.min(buffer.length, 160) }, (_, index) =>
      buffer.getLine(Math.max(0, buffer.length - 160) + index)?.translateToString(true) ?? "");
    return { visible: lines.join(" ").replace(/\s+/gu, " "), exited: page.exited };
  }

  resize(cols: number, rows: number) { this.emulator.resize(cols, rows); }
  dispose() { this.emulator.dispose(); }
}
