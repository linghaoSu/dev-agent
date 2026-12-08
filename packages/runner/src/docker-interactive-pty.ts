import type { Writable } from "node:stream";
import type { DockerNativeCodexTurn } from "./agent-runner.ts";

type Size = { cols: number; rows: number };
const peerPrefix = "ci-agent-owned-codex ";
const uuid = /^(?!00000000-0000-0000-0000-000000000000$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const itemId = /^[a-zA-Z0-9_.-]{1,128}$/;

export class DockerInteractivePty {
  private nextId = 0;
  private pending?: { id: number; complete(error?: Error, size?: Size): void };
  private receiveBuffer = "";

  constructor(private readonly input: Writable, private readonly observeCodexTurn?: (turn: DockerNativeCodexTurn) => void) {}

  write(data: string | Buffer): void {
    if (this.pending) throw new Error("Docker terminal resize is pending");
    this.send({ type: "input", data: Buffer.from(data).toString("base64") });
  }

  async resize(cols: number, rows: number, authorize?: () => Promise<void>): Promise<Size> {
    if (!Number.isSafeInteger(cols) || cols < 2 || cols > 500 || !Number.isSafeInteger(rows) || rows < 2 || rows > 400) {
      throw new Error("Invalid Docker terminal size");
    }
    await authorize?.();
    if (this.pending) throw new Error("Docker terminal resize is already pending");
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const complete = (error?: Error, size?: Size) => {
        clearTimeout(timer);
        this.pending = undefined;
        if (error || !size) reject(error ?? new Error("Docker terminal resize is unconfirmed"));
        else if (size.cols !== cols || size.rows !== rows) reject(new Error("Docker terminal resize readback differs"));
        else resolve(size);
      };
      const timer = setTimeout(() => complete(), 5_000);
      timer.unref();
      this.pending = { id, complete };
      try {
        this.send({ type: "resize", id, cols, rows });
      } catch (error) {
        complete(error instanceof Error ? error : undefined);
      }
    });
  }

  readControl(chunk: Buffer | string, onOutput: (text: string) => void): void {
    this.receiveBuffer += String(chunk);
    let newline: number;
    while ((newline = this.receiveBuffer.indexOf("\n")) !== -1) {
      const line = this.receiveBuffer.slice(0, newline + 1);
      this.receiveBuffer = this.receiveBuffer.slice(newline + 1);
      if (this.observeCodexTurn && line.startsWith(peerPrefix)) {
        this.readCodexTurn(line.slice(peerPrefix.length));
        continue;
      }
      if (!this.readReceipt(line)) onOutput(line);
    }
  }

  close(): void {
    this.pending?.complete(new Error("Docker terminal exited during resize"));
  }

  private send(frame: object): void {
    if (!this.input.writable) throw new Error("Docker terminal input has closed");
    this.input.write(JSON.stringify(frame) + "\n");
  }

  private readCodexTurn(line: string): void {
    if (line.length > 8192) return;
    try {
      const receipt = JSON.parse(line) as Partial<DockerNativeCodexTurn> & { type?: string };
      const { threadId, turnId, items } = receipt;
      if (receipt.type !== "codexCompletedTurn" || typeof threadId !== "string" || !uuid.test(threadId) ||
          typeof turnId !== "string" || !uuid.test(turnId) || !Array.isArray(items) || items.length < 2 || items.length > 32) return;
      if (!items.every(item => typeof item?.id === "string" && itemId.test(item.id) &&
          (item.type === "userMessage" || item.type === "agentMessage")) || new Set(items.map(item => item.id)).size !== items.length) return;
      if (!items.some(item => item.type === "userMessage") || !items.some(item => item.type === "agentMessage")) return;
      this.observeCodexTurn?.({ threadId, turnId, items: items.map(({ id, type }) => ({ id, type })) });
    } catch { /* Peer metadata is optional and never goes to terminal output. */ }
  }

  private readReceipt(line: string): boolean {
    let receipt: { type?: string; id?: number; cols?: number; rows?: number } | null;
    try {
      receipt = JSON.parse(line);
    } catch {
      return false;
    }
    if (receipt?.type !== "resized") return false;
    const { id, cols, rows } = receipt;
    if (this.pending && this.pending.id === id && typeof cols === "number" && typeof rows === "number") {
      this.pending.complete(undefined, { cols, rows });
    }
    return true;
  }
}
