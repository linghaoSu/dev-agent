import type { Duplex } from "node:stream";

export function turnClient(pipe: Duplex):
  (signal: AbortSignal, expectedTurnId?: string) => Promise<{
    threadId: string;
    turnId: string;
    preview: { text: string; answer: string };
  } | undefined>;
