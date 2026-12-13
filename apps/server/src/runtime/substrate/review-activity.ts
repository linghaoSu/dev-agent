import { z } from "zod";

// No shell fragments, tool input/output, messages or paths supplied as free text.
// The client describes a known operation. Only this projection becomes an operator log.
const step = z.object({
  tool: z.enum(["git status", "git diff", "git diff --stat", "git show", "git log", "git rev-parse",
    "git ls-files", "git grep", "git", "cat", "sed", "rg", "ls", "find", "head", "tail", "pwd",
    "node", "python", "python3", "pnpm", "npm", "yarn", "go", "cargo", "curl", "browser", "shell"]),
  file: z.enum(["package.json", "pnpm-lock.yaml", "README.md", "AGENTS.md", "index.html",
    "preview/index.html", "go.mod", "tsconfig.json", "Cargo.toml"]).optional(),
  status: z.enum(["completed", "failed"]),
  exitCode: z.number().int().min(0).max(255).optional(),
  durationMs: z.number().int().min(0).max(86_400_000).optional(),
}).strict().refine(s => s.exitCode === undefined || (s.exitCode === 0) === (s.status === "completed"));

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const reviewActivity = z.object({
  steps: z.array(step).max(80),
  truncated: z.literal(true).optional(),
  usage: z.object({ input_tokens: count, cached_input_tokens: count, output_tokens: count }).strict()
    .refine(u => u.cached_input_tokens <= u.input_tokens && Number.isSafeInteger(u.input_tokens + u.output_tokens)).optional(),
}).strict().refine(a => a.steps.length > 0 || a.usage !== undefined || a.truncated);

export function activityLogs(taskId: string, activity: z.infer<typeof reviewActivity>) {
  const logs: { taskId: string; stream: string; message: string }[] = [];
  if (activity.steps.length || activity.truncated) {
    logs.push({ taskId, stream: "system", message:
      "Codex 按执行顺序回传命令摘要。时间为回执接收时间，已隐藏参数和输出。" +
      (activity.truncated ? "超过采集上限，仅展示部分步骤。" : "") });
  }
  for (const [index, command] of activity.steps.entries()) {
    const tool = command.tool === "shell" ? "执行命令" : command.tool === "browser" ? "浏览器工具" : command.tool;
    logs.push({ taskId, stream: "stdout", message: JSON.stringify({ type: "item.completed", item: {
      type: "command_execution", id: "review-command-" + index,
      command: command.file ? tool + " " + command.file : tool,
      status: command.status, exit_code: command.exitCode, duration_ms: command.durationMs,
    } }) });
  }
  // Client totals are for the transcript only. The gateway accounts for provider
  // responses separately. Do not feed these rows to the billing ingest path.
  // A usage-only result doesn't prematurely close the turn before Worker adds
  // the verified final assistant message.
  if (activity.usage) logs.push({ taskId, stream: "stdout",
    message: JSON.stringify({ type: "result", usage: activity.usage }) });
  return logs;
}
