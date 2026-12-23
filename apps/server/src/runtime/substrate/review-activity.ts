import { z } from "zod";

// The ordinary transcript only carries the structured summary. Free text
// stays on a separate column exclusively for the authenticated task UI.
const step = z.object({
  tool: z.enum(["git status", "git diff", "git diff --stat", "git show", "git log", "git rev-parse",
    "git ls-files", "git grep", "git", "cat", "sed", "rg", "ls", "find", "head", "tail", "pwd",
    "node", "python", "python3", "pnpm", "npm", "yarn", "go", "cargo", "curl", "browser", "shell",
    "read", "edit", "write", "glob", "agent"]),
  file: z.enum(["package.json", "pnpm-lock.yaml", "README.md", "AGENTS.md", "index.html",
    "preview/index.html", "go.mod", "tsconfig.json", "Cargo.toml"]).optional(),
  command: z.string().min(1).max(4096).optional(),
  output: z.string().max(8192).optional(),
  truncated: z.literal(true).optional(),
  status: z.enum(["running", "completed", "failed"]),
  exitCode: z.number().int().min(0).max(255).optional(),
  durationMs: z.number().int().min(0).max(86_400_000).optional(),
}).strict().refine(s => (s.output === undefined || !!s.command) && (s.exitCode === undefined ||
  (s.status !== "running" && (s.exitCode === 0) === (s.status === "completed"))));

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const reviewActivity = z.object({
  steps: z.array(step).max(80),
  truncated: z.literal(true).optional(),
  usage: z.object({ input_tokens: count, cached_input_tokens: count, output_tokens: count }).strict()
    .refine(u => u.cached_input_tokens <= u.input_tokens && Number.isSafeInteger(u.input_tokens + u.output_tokens)).optional(),
}).strict().refine(a => a.steps.length > 0 || a.usage !== undefined || a.truncated);

type Activity = z.infer<typeof reviewActivity>;
export const liveActivity = reviewActivity;

export function summary(activity: Activity): Activity {
  return { ...activity, steps: activity.steps.map(({ command: _command, output: _output, ...rest }) => rest) };
}

export function activityLogs(taskId: string, activity: z.infer<typeof reviewActivity>) {
  const logs: { taskId: string; stream: string; message: string; operatorMessage?: string; id?: string }[] = [];
  if (activity.steps.length || activity.truncated) {
    logs.push({ taskId, stream: "system", message: "沙箱执行过程按顺序展示，时间为服务端接收时间。" });
  }
  for (const [index, command] of activity.steps.entries()) {
    if (command.tool === "agent") {
      const id = "review-command-" + index;
      const item = { type: "agent_message", id, text: "Agent 输出（详情见认证视图）" };
      logs.push({ taskId, stream: "stdout", message: JSON.stringify({ type: "item.completed", item }),
        ...(command.command && { operatorMessage: JSON.stringify({ type: "item.completed",
          item: { ...item, text: command.command + (command.truncated ? "\n[内容已截断]" : "") } }) }) });
      continue;
    }
    const tool = command.tool === "shell" ? "执行命令" : command.tool === "browser" ? "浏览器工具" : command.tool;
    const type = command.status === "running" ? "item.started" : "item.completed";
    const item = { type: "command_execution", id: "review-command-" + index,
      command: command.file ? tool + " " + command.file : tool,
      status: command.status, exit_code: command.exitCode, duration_ms: command.durationMs };
    logs.push({ taskId, stream: "stdout", message: JSON.stringify({ type, item }),
      ...(command.command && { operatorMessage: JSON.stringify({ type, item: { ...item, command: command.command,
        aggregated_output: (command.output ?? "") + (command.truncated ? "\n[内容已截断]" : "") } }) }) });
  }
  if (activity.truncated) logs.push({ taskId, stream: "system", message: "超过采集上限，仅展示部分步骤。" });
  // Client totals are for the transcript only. The gateway accounts for provider
  // responses separately. Do not feed these rows to the billing ingest path.
  // A usage-only result doesn't prematurely close the turn before Worker adds
  // the verified final assistant message.
  if (activity.usage) logs.push({ taskId, stream: "stdout",
    message: JSON.stringify({ type: "result", usage: activity.usage }) });
  return logs;
}
