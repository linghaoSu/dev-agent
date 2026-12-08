import type { AxExecutionIdentity } from "@ci-agent/shared";
import { isDeepStrictEqual } from "node:util";

export interface AxSessionPtyBinding {
  version: 1;
  scope: { wrapperPid: number; command: string[]; cwd: string; paired?: true };
  bootId: string;
  chain: Array<{ pid: number; startTicks: string; ppid: string; pgrp: string; session: string; ttyNr: string;
    executable: string; executableStat: Record<string, string>; cwd: string; namespaces: Record<string, string> }>;
  native: AxSessionPtyBinding["chain"][number];
  tty: { target: string; dev: string; ino: string; rdev: string; mode: string };
}
export interface AxSessionTerminalState {
  version: 1;
  image: string;
  manifestHash: string;
  processId: string;
  binding: AxSessionPtyBinding;
  resize?: { phase: "pending" | "confirmed"; execution: AxExecutionIdentity; sequence: number; cols: number; rows: number };
}
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export function assertAxSessionTerminalState(value: AxSessionTerminalState, execution: AxExecutionIdentity, processId?: string): void {
  const fail = () => { throw new Error("Invalid saved AX Session terminal binding"); };
  if (!value || value.version !== 1 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(value.image)
      || !digest(value.manifestHash) || value.processId !== processId || !processId || JSON.stringify(value).length > 32768) fail();
  const b = value.binding, command = ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash];
  if (!b || b.version !== 1 || !/^[a-f0-9-]{36}$/.test(b.bootId) || !isDeepStrictEqual(b.scope?.command, command)
      || (b.scope.paired !== undefined && b.scope.paired !== true)
      || !Number.isSafeInteger(b.scope.wrapperPid) || b.scope.wrapperPid < 2 || !b.scope.cwd?.startsWith("/workspace/")
      || !Array.isArray(b.chain) || b.chain.length < 2 || b.chain.length > 9 || b.chain[0]?.pid !== b.scope.wrapperPid
      || !isDeepStrictEqual(b.chain.at(-1), b.native) || !/^\/dev\/pts\/\d+$/.test(b.tty?.target)) fail();
  for (const p of b.chain) {
    if (!Number.isSafeInteger(p.pid) || p.pid < 2 || !/^\d+$/.test(p.startTicks) || !p.executable?.startsWith("/") || !p.cwd?.startsWith("/")
        || ["ppid", "pgrp", "session", "ttyNr"].some(k => !/^-?\d+$/.test(p[k as "ppid"]))
        || ["pid", "mnt", "user"].some(k => !/^[a-z]+:\[\d+\]$/.test(p.namespaces?.[k] ?? ""))
        || ["dev", "ino", "rdev", "mode", "size", "mtimeNs", "ctimeNs"].some(k => !/^\d+$/.test(p.executableStat?.[k] ?? ""))) fail();
  }
  if (["dev", "ino", "rdev", "mode"].some(k => !/^\d+$/.test(b.tty[k as "dev"]))) fail();
  const r = value.resize;
  if (r) {
    const e = r.execution;
    if (!["pending", "confirmed"].includes(r.phase) || !Number.isSafeInteger(r.sequence) || r.sequence < 1 ||
        !Number.isSafeInteger(r.cols) || r.cols < 2 || r.cols > 500 || !Number.isSafeInteger(r.rows) || r.rows < 2 || r.rows > 400 ||
        !e || !/^pty-[a-f0-9-]{36}$/.test(e.executionId) || !digest(e.requestHash) || !isDeepStrictEqual(e.task, execution.task)
        || e.directory !== `${execution.directory}/pty/.ci-agent/executions/${e.executionId}`
        || !new RegExp(`^${e.directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/inputs/[a-f0-9-]{36}/request\\.json$`).test(e.requestPath)) fail();
  }
}
export function assertAxSessionTerminalTransition(before: AxSessionTerminalState | undefined, after: AxSessionTerminalState | undefined): void {
  if (!before) return;
  if (!after || !isDeepStrictEqual({ ...before, resize: undefined }, { ...after, resize: undefined }))
    throw new Error("AX Session cannot replace its saved terminal binding");
  const old = before.resize, next = after.resize;
  if (!old) return;
  if (!next || (old.phase === "pending" && (!isDeepStrictEqual({ ...old, phase: undefined }, { ...next, phase: undefined })
      || !["pending", "confirmed"].includes(next.phase))) || (old.phase === "confirmed" && !isDeepStrictEqual(old, next) &&
      (next.phase !== "pending" || next.execution.executionId === old.execution.executionId)))
    throw new Error("AX Session cannot replay or discard an unconfirmed terminal resize");
}
