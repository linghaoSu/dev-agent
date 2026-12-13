import { constants } from "node:fs";
import { open } from "node:fs/promises";

const windowBytes = 512 * 1024;
const tools = new Set(["cat", "sed", "rg", "ls", "find", "head", "tail", "pwd", "node", "python",
  "python3", "pnpm", "npm", "yarn", "go", "cargo", "curl"]);
const git = new Set(["status", "diff", "show", "log", "rev-parse", "ls-files", "grep"]);
const files = new Set(["package.json", "pnpm-lock.yaml", "README.md", "AGENTS.md", "index.html",
  "preview/index.html", "go.mod", "tsconfig.json", "Cargo.toml"]);

// Only the leading tool and an exact, public filename from a simple read.
// Never publish arbitrary argv, shell text, selectors, output or assistant drafts.
function describe(command) {
  if (typeof command !== "string" || command.length > 4096) return { tool: "shell" };
  const script = /^(?:\/bin\/)?(?:sh|bash|zsh) -l?c (['"])(.*)\1$/u.exec(command)?.[2] ?? command;
  const [name, arg, flag, extra] = script.trim().split(/\s+/u, 4);
  if (name === "git") {
    if (arg === "diff" && flag === "--stat") return { tool: "git diff --stat" };
    return { tool: git.has(arg) ? "git " + arg : "git" };
  }
  if (name === "ci-agent-playwright" || name === "/usr/local/bin/ci-agent-playwright") return { tool: "browser" };
  if (!tools.has(name)) return { tool: "shell" };
  const file = arg?.replace(/^\.\//u, "");
  return ["cat", "head", "tail", "ls"].includes(name) && files.has(file) && !flag && !extra
    ? { tool: name, file } : { tool: name };
}

function completedCommand(item) {
  const step = describe(item.command);
  const exit = item.exit_code;
  if (Number.isInteger(exit) && exit >= 0 && exit <= 255) {
    step.exitCode = exit;
    step.status = exit === 0 ? "completed" : "failed";
  } else if (item.status === "completed" || item.status === "failed") {
    step.status = item.status;
  } else return;
  if (Number.isInteger(item.duration_ms) && item.duration_ms >= 0 && item.duration_ms <= 86_400_000) {
    step.durationMs = item.duration_ms;
  }
  return step;
}

function totals(usage) {
  const { input_tokens, cached_input_tokens = 0, output_tokens } = usage ?? {};
  if ([input_tokens, cached_input_tokens, output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)
    && cached_input_tokens <= input_tokens && Number.isSafeInteger(input_tokens + output_tokens)) {
    return { input_tokens, cached_input_tokens, output_tokens };
  }
}

export function reviewActivityResult(result, head, tail) {
  const seen = new Set();
  const steps = [];
  let usage;
  let truncated = tail !== undefined;
  // A cut window may start or end inside a frame. Never interpret either fragment.
  const first = head.split("\n");
  if (truncated) first.pop();
  const lines = truncated ? first.concat(tail.split("\n").slice(1)) : first;
  for (const line of lines) {
    if (!line.includes('"item.completed"') && !line.includes('"turn.completed"')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === "turn.completed") {
      usage = totals(event.usage);
      continue;
    }
    const item = event?.item;
    if (event?.type !== "item.completed" || item?.type !== "command_execution") continue;
    if (typeof item.id !== "string" || !item.id || item.id.length > 256 || seen.has(item.id)) continue;
    if (steps.length >= 80) { truncated = true; continue; }
    const step = completedCommand(item);
    if (!step) continue;
    seen.add(item.id);
    steps.push(step);
  }
  if (!steps.length && !usage && !truncated) return result;
  const activity = { steps, ...(usage && { usage }), ...(truncated && { truncated }) };
  const augmented = { ...result, activity };
  if (Buffer.byteLength(JSON.stringify(augmented)) <= 512 * 1024) return augmented;
  activity.steps = [];
  activity.truncated = true;
  return Buffer.byteLength(JSON.stringify(augmented)) <= 512 * 1024 ? augmented : result;
}

export async function withReviewActivity(result, output) {
  const file = await open(output + "/stdout.jsonl", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || info.nlink !== 1) return result;
    async function read(offset, size) {
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await file.read(bytes, 0, size, offset);
      if (bytesRead !== size) throw new Error("Short activity read");
      return bytes.toString("utf8");
    }
    if (info.size <= windowBytes * 2) return reviewActivityResult(result, await read(0, info.size));
    return reviewActivityResult(result, await read(0, windowBytes), await read(info.size - windowBytes, windowBytes));
  } finally { await file.close(); }
}
