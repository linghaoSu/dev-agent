// Types shared by the AX Session runtime, its recovery command and its history
// archive. They live here so `ax-session-runtime` → `ax-session-recovery-command`
// → `ax-session-history-archive` → `ax-session-runtime` is not an import cycle;
// each owning module re-exports its type under the original name.
import type { AxExecutionIdentity } from "@ci-agent/shared";
import type { AxPrivateFile } from "@ci-agent/runner/src/ax/execution.ts";

/** Missing is a positive gRPC NOT_FOUND observation, never an exit receipt. */
export type AxSessionNativeObservation = { state: "missing" }
  | { state: "exited"; osPid: number; exitCode: number; commandHash: string };

/** Identity of one private history archive: Task, user, credential and Provider. */
export interface AxHistoryArchiveScope { taskId: string; gitlabUserId: number; credentialId?: string; provider: "default" | "copilot" | "custom" }

export interface AxHistoryArchiveBinding extends AxHistoryArchiveScope {
  version: 1; projectId: number; mergeRequestIid?: number; issueIid?: number;
  headSha?: string; workspaceHeadSha?: string; generation?: number; workspace: string; sourceSessionId: string;
  execution: AxExecutionIdentity;
}

export type AxSessionHistory = { status: "resumed"; sessionId: string; files: AxPrivateFile[] }
  | { status: "fresh"; reason: string; files: [] };

/** A bounded, private rollout carried through workspace startup until the agent request is sealed. */
export type AxStagedSourceHistory = ({ status: "fresh"; reason: string; contentHash: null; encryptedHistory: null }
  | { status: "resumed"; reason: null; contentHash: string; encryptedHistory: string }) & { scopeKey?: string };
