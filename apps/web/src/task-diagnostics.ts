import { executionFailureCategories, executionFailureStages, type AgentLog, type Task } from "@ci-agent/shared";

export const reportIssueUrl = "https://github.com/linghaoSu/dev-agent/issues/new";

type DiagnosticTask = Pick<Task, "agent" | "status" | "trigger" | "runnerExecution" | "execution">;

const runtimeSignals: ReadonlyArray<[RegExp, string]> = [
  [/^Preparing (?:merge request|issue|project) workspace\b/, "Preparing workspace"],
  [/^Checking (?:claude|codex|opencode) auth\b/, "Checking agent authentication"],
  [/^Routing (?:claude|codex|opencode) through provider proxy\b/, "Using provider proxy"],
  [/^Issued per-task Copilot proxy token\b/, "Issued scoped Copilot credential"],
  [/\bno free workers available\b/i, "No free AX workers"],
  [/等待 AX worker 超时/, "Timed out waiting for AX worker"],
  [/\bno model endpoints available given user constraints\b/i, "No compatible provider model endpoint"],
  [/\bpreflight failed with exit code 127\b/, "Agent executable missing (preflight exit 127)"],
  [/^Task failed:/, "Task failed"],
];

export function formatTaskDiagnostics(task: DiagnosticTask, logs: ReadonlyArray<AgentLog>): string {
  const lines = [
    "Dev Agent diagnostics",
    `Agent: ${task.agent}`,
    `Trigger: ${task.trigger}`,
    `Status: ${task.status}`,
    `Runtime: ${task.execution?.backend ?? task.runnerExecution?.backend ?? "unknown"}`,
  ];
  const failure = task.execution?.failure;
  if (failure && executionFailureStages.includes(failure.stage) && executionFailureCategories.includes(failure.category)) {
    lines.push(`Failure stage: ${failure.stage}`, `Failure category: ${failure.category}`);
    if (Number.isInteger(failure.exitCode)) lines.push(`Exit code: ${failure.exitCode}`);
  }
  lines.push("");
  const headerLength = lines.length;

  const firstTimestamp = Date.parse(logs[0]?.timestamp ?? "");
  for (const log of logs) {
    // These labels are literals, never copied from the runtime. In particular,
    // URLs, user output and the text next to recognized errors stay private.
    if (log.stream !== "system" && log.stream !== "stderr") continue;
    const label = runtimeSignals.find(([pattern]) => pattern.test(log.message))?.[1];
    if (!label) continue;
    const elapsed = Date.parse(log.timestamp) - firstTimestamp;
    const prefix = Number.isFinite(elapsed) && elapsed >= 0 ? `+${elapsed} ms ` : "";
    lines.push(`${prefix}[${log.stream}] ${label}`);
  }

  if (lines.length === headerLength) lines.push("No recognized diagnostic events in the loaded logs.");
  return `${lines.join("\n")}\n`;
}

export function downloadTaskDiagnostics(task: DiagnosticTask, logs: ReadonlyArray<AgentLog>): void {
  const blob = new Blob([formatTaskDiagnostics(task, logs)], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const download = document.createElement("a");
  download.href = url;
  download.download = "dev-agent-diagnostics.txt";
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
