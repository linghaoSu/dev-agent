import { taskControlHash as hash } from "../../apps/server/src/task-control.ts";
import type { ControlledRuntimeIsolationPolicy, ControlledRuntimeRecord } from "../../apps/server/src/task-control-types.ts";
import { codexControlledNativeCommand } from "../../packages/runner/src/codex-controlled-bridge.ts";

// Synthetic durable-state fixtures only. They prove JSON/CAS fences, never an
// actual Linux process census, a model invocation or tool quiescence.
export const syntheticBirth = (pid: number) => ({ platform: "linux" as const, pid, startTicks: `${pid * 100}`,
  bootId: "a27e2ca4-836c-4ce9-902b-0d4e1903a7d4" });
export const syntheticIsolationPolicy = (backend: "ax" | "docker", receiptHash: string): ControlledRuntimeIsolationPolicy => ({
  kind: "exclusive-linux-pid-namespace", receiptHash, nodeExecutableHash: hash("synthetic-node-ELF"),
  pid1: { role: backend === "docker" ? "anchor" : "guest", command: backend === "docker" ? ["sleep", "infinity"] : ["/opt/ax/guest", "serve"], executableHash: hash("synthetic-pid1-ELF") },
});
/** The policy production AX creates: the dedicated Guest is kept alive by the pinned image Node. */
export const syntheticAxNodeAnchoredPolicy = (receiptHash: string): ControlledRuntimeIsolationPolicy => ({
  ...syntheticIsolationPolicy("ax", receiptHash),
  anchor: { command: ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"], executableHash: hash("synthetic-node-ELF") },
});
export function syntheticIsolationRecord(record: ControlledRuntimeRecord): ControlledRuntimeRecord {
  const frozen = record.frozen!, policy = record.plan.isolationPolicy, execution = record.plan.execution;
  const ref = (pid: number, command: readonly string[], executableHash: string, birth = syntheticBirth(pid)) => ({
    pid, birth, commandHash: hash(command), cmdlineHash: hash(["synthetic-raw-argv", pid]), executableHash,
  });
  const executionWrapper = { ...ref(record.ownerPid!, ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash], policy.nodeExecutableHash),
    launchReceiptHash: hash({ backend: record.plan.launch.backend, processId: record.processId, ownerPid: record.ownerPid, execution, pins: record.plan.pins }),
    execution: { requestPath: execution.requestPath, directory: execution.directory, requestHash: execution.requestHash } };
  return { ...record, executionWrapper, isolationRoles: {
    isolation: { kind: policy.kind, pidNamespace: "pid:[12345]", bootId: frozen.nativeBirth.bootId!, receiptHash: policy.receiptHash },
    pid1: { role: policy.pid1.role, reference: ref(1, policy.pid1.command, policy.pid1.executableHash) },
    native: ref(frozen.native.pid, codexControlledNativeCommand(record.plan.bridgeLaunch.executable, record.plan.pins.bridgeModuleHash), record.plan.launch.executableHash, frozen.nativeBirth as ReturnType<typeof syntheticBirth>),
    daemon: ref(frozen.daemonBirth.pid, ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", record.plan.root], policy.nodeExecutableHash, frozen.daemonBirth as ReturnType<typeof syntheticBirth>),
    executionWrapper, censusReceiptHash: hash("synthetic-actual-exit0-census-receipt"), bootstrapJournalOffset: "100",
    ...(policy.anchor ? { anchor: ref(9, policy.anchor.command, policy.anchor.executableHash) } : {}),
  } };
}
