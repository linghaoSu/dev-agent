export interface LinuxProcIdentity {
  startTicks: string;
  ppid: number;
  pgrp: number;
  session: number;
  numThreads: number;
  state: string;
}
export interface LinuxProcessCensus {
  platform: "linux";
  startedAtNs: string;
  finishedAtNs: string;
  bootId: string;
  pidNamespace: string;
  collectorPid: number;
  collectorModuleHash: string;
  processes: Array<LinuxProcIdentity & {
    pid: number;
    birth: { platform: "linux"; pid: number; startTicks: string; bootId: string };
    commandHash: string | null;
    cmdlineHash: string;
    tidsHash: string;
    executableHash: string | null;
    executableBasename: string | null;
    executableError: string | null;
    fdCount: number;
    stoppedThreadsVerified: boolean;
  }>;
}
export interface ControlledQuiescenceReceipt {
  kind: "codex_bridge_tools_quiescent";
  nativeHash: string;
  executionId: string;
  requestHash: string;
  turnId: string;
  epoch: number;
  turnEndReceiptHash: string;
  journalCursor: string;
  evidenceHash: string;
}
export interface ControlledQuiescenceResult {
  toolsQuiescent: boolean;
  receipt?: ControlledQuiescenceReceipt;
  code?: string;
  evidence: {
    version: number;
    isolation: unknown;
    binding: unknown;
    samples: Array<{ censusHash: string; stateHash: string; processes: Array<Record<string, unknown>> }>;
  };
  evidenceHash: string;
  blockedProcesses?: unknown[];
}
export function codexQuiescenceHash(value: unknown): string;
export function assertStableProcIdentity(pid: number, before: LinuxProcIdentity, after: LinuxProcIdentity,
  tids: string[], afterTids: string[]): void;
export function readLinuxProcessCensus(): LinuxProcessCensus;
export function collectLinuxProcessCensusPair(): Promise<{
  version: 1; kind: "census-pair"; moduleHash: string; samples: [LinuxProcessCensus, LinuxProcessCensus];
}>;
export function reduceControlledQuiescence(request: unknown, first: unknown, second: unknown): ControlledQuiescenceResult;
