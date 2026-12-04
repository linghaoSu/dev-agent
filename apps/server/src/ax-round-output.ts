/**
 * The bounded collection of an AX round's output for its parser (the review view's rounds, !662 review). On AX the
 * agent's output reaches the Task's log through the execution's checkpoints; the parts a round parses are collected here,
 * each stream within its own bound, keeping its latest part:
 * - stdout carries the agent's frames, its final answer and usage last (the parser reads only stdout:
 *   parseAgentTranscript / finalAssistantMessage in @ci-agent/shared); an AX output line is at most 8 MiB
 *   (ax-execution.ts), so its last full line always fits;
 * - stderr is never parsed: a little of it is kept for the round's own log reading, and a flood of it never pushes stdout out.
 * The Task's log keeps all of both.
 */
export const AX_ROUND_OUTPUT_MAX_BYTES = { stdout: 16 * 1024 * 1024, stderr: 256 * 1024 } as const;

export type AxRoundStream = keyof typeof AX_ROUND_OUTPUT_MAX_BYTES;
export interface AxRoundOutputEntry { stream: AxRoundStream; message: string; timestamp: string }

export class AxRoundOutput {
  private seq = 0;
  private readonly kept: Record<AxRoundStream, Array<AxRoundOutputEntry & { seq: number }>> = { stdout: [], stderr: [] };
  private readonly bytes: Record<AxRoundStream, number> = { stdout: 0, stderr: 0 };
  /** Whether a stream's earliest part was dropped to stay within its bound. */
  readonly dropped: Record<AxRoundStream, boolean> = { stdout: false, stderr: false };

  push(stream: AxRoundStream, message: string): void {
    const kept = this.kept[stream];
    kept.push({ stream, message, timestamp: new Date().toISOString(), seq: this.seq++ });
    this.bytes[stream] += Buffer.byteLength(message);
    // stdout keeps at least its latest chunk (it always fits); stderr drops whatever does not.
    while (this.bytes[stream] > AX_ROUND_OUTPUT_MAX_BYTES[stream] && (kept.length > 1 || stream === "stderr")) {
      this.bytes[stream] -= Buffer.byteLength(kept.shift()!.message);
      this.dropped[stream] = true;
    }
  }

  /** What is kept, both streams in the order it arrived. */
  entries(): AxRoundOutputEntry[] {
    return [...this.kept.stdout, ...this.kept.stderr].sort((a, b) => a.seq - b.seq)
      .map(({ stream, message, timestamp }) => ({ stream, message, timestamp }));
  }

  /** The task log line that says the parsed stdout was cut, or undefined when it was not. */
  droppedNotice(): string | undefined {
    return this.dropped.stdout
      ? `AX round output exceeded ${AX_ROUND_OUTPUT_MAX_BYTES.stdout / 1024 / 1024} MiB on stdout: only its latest part is parsed for this round (the log keeps all of it)`
      : undefined;
  }
}
