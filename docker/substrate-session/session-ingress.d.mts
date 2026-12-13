import type { Server } from "node:http";
import type { turnClient } from "./turn-channel.mjs";

export function turnSelectionEnabled(bootstrapOrigin: string | undefined, binding: {
  origin: string; turnSelectionVersion?: unknown;
}): boolean;
export function createSessionServer(opts: {
  actorUid: string; sessionId: string; generation: string; capability: string; selection: boolean;
  currentRoot(): string | undefined;
  pty: {
    readLatestCompletedTurn?: ReturnType<typeof turnClient>;
    activity?(): Promise<unknown>;
    output?(after: number): unknown;
  };
}): Server;
