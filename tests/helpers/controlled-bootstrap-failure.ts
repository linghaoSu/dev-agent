/** Synthetic fixture only; this is not an actual Guest or release receipt. */
import { createHash } from "node:crypto";
import { CONTROLLED_BOOTSTRAP_FAILURE_PINS, type ControlledRuntimeRecord } from "../../apps/server/src/task-control-runtime.ts";
import { taskControlHash } from "../../apps/server/src/task-control.ts";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function syntheticBootstrapFailureRecord(base: ControlledRuntimeRecord): ControlledRuntimeRecord {
  const record = structuredClone(base);
  record.plan.pins = { ...record.plan.pins, ...CONTROLLED_BOOTSTRAP_FAILURE_PINS };
  const plan = record.plan, bootId = "00000000-0000-0000-0000-000000000001";
  const row = (pid: number, command: readonly string[], executableHash: string, executableBasename: string, ppid = 1) => ({
    pid, ppid, state: "S", birth: { platform: "linux", pid, startTicks: String(pid * 100), bootId },
    commandHash: taskControlHash(command), cmdlineHash: hash(JSON.stringify(command)), executableHash, executableBasename,
  });
  const collectorPid = record.ownerPid === 5 ? 6 : 5, command = ["node", "/opt/ci-agent/codex-controlled-quiescence.mjs", "census-pair"];
  const processes = [row(1, plan.isolationPolicy.pid1.command, plan.isolationPolicy.pid1.executableHash, "ax-task-runner", 0),
    ...(plan.isolationPolicy.anchor ? [row(10, plan.isolationPolicy.anchor.command, plan.isolationPolicy.anchor.executableHash,
      plan.isolationPolicy.anchor.command[0].includes("node") ? "node" : "sleep")] : []),
    row(collectorPid, command, plan.isolationPolicy.nodeExecutableHash, "node")];
  const sample = (startedAtNs: string, finishedAtNs: string) => ({ platform: "linux", bootId, pidNamespace: "pid:[1234]", startedAtNs, finishedAtNs,
    collectorPid, collectorModuleHash: plan.pins.censusModuleHash, processes });
  const census = { processId: "synthetic-readonly-census", pid: collectorPid, command, exitCode: 0, stdout: JSON.stringify({ version: 1, kind: "census-pair",
    moduleHash: plan.pins.censusModuleHash, samples: [sample("1000000000", "1000000001"), sample("2000000000", "2000000001")] }) };
  const identity = { version: 1, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash };
  const reason = "unsafe_directory" as const, stderr = JSON.stringify({ version: 1, kind: "error", code: reason }) + "\n";
  return { ...record, phase: "exited", bootstrapFailure: { version: 1, reason, ownerPid: record.ownerPid!,
    owner: { processId: record.processId!, executionId: identity.executionId, requestHash: identity.requestHash, exitCode: 1,
      resultHash: hash(JSON.stringify({ ...identity, exitCode: 1, signal: null })), offsets: { stdout: 0, stderr: Buffer.byteLength(stderr) } },
    startedHash: hash(JSON.stringify(identity)), stdoutHash: hash(""), stderrHash: hash(stderr),
    readFileAbsence: ["launch-intent.json", "events.ndjson", "control.sock"], census } };
}
