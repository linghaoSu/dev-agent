import type { Writable } from "node:stream";

type Size = { cols: number; rows: number };

export class DockerInteractivePty {
  private nextId = 0;
  private pending?: { id: number; complete(error?: Error, size?: Size): void };
  private receiveBuffer = "";

  constructor(private readonly input: Writable) {}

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
