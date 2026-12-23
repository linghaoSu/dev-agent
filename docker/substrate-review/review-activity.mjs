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

// Only the command event's own fields can enter this projection. Strip known
// values before bounding the output so a cut cannot expose a secret prefix.
export function activityText(secrets) {
  // Match the shared redactor: short environment values such as "/" are ordinary command text.
  const values = [...new Set(secrets.filter(s => typeof s === "string" && s.length >= 12))].sort((a, b) => b.length - a.length);
  return text => {
    let result = text
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/giu, "[REDACTED]")
      .replace(/\b((?:proxy-)?authorization|private-token|job-token|x-api-key|cookie|set-cookie)["']?\s*:\s*[^\r\n]*/giu, "$1: [REDACTED]")
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9_+.\/=~-]{8,}/giu, "$1 [REDACTED]")
      .replace(/\b(?:glpat-|glrt-|github_pat_|gh[pousr]_|sk-)[A-Za-z0-9_-]{12,}/gu, "[REDACTED]")
      .replace(/(https?:\/\/)[^\s/@"']+@/giu, "$1[REDACTED]@");
    for (const value of values) if (result.includes(value)) result = result.replaceAll(value, "[REDACTED]");
    return result.replaceAll("\0", "�").toWellFormed();
  };
}

// Reserve completion metadata for each still-running command.
function size(step) { return Buffer.byteLength(JSON.stringify(step)) + (step.status === "running" ? 128 : 1); }

function describeClaudeTool(name, input) {
  if (name === "Bash") return describe(input?.command);
  if (name === "Read") return { tool: "read" };
  if (name === "Edit" || name === "MultiEdit") return { tool: "edit" };
  if (name === "Write") return { tool: "write" };
  if (name === "Grep") return { tool: "rg" };
  if (name === "Glob") return { tool: "glob" };
  return { tool: "shell" };
}

function claudeToolCommand(name, input) {
  if (name === "Bash" && typeof input?.command === "string") return input.command;
  const target = input?.file_path ?? input?.path ?? input?.pattern ?? input?.url;
  return typeof target === "string" && target.trim() ? `${name} ${target}` : String(name || "tool");
}

function claudeToolOutput(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "")).filter(Boolean).join("\n");
  }
  return "";
}

function appendStep(state, id, step, rawCommand, rawOutput, started) {
  const { steps, seen } = state;
  if (typeof id !== "string" || !id || id.length > 256 || seen.has(id)) return;
  const index = state.pending?.get(id);
  if (started && index !== undefined) return;
  if (index === undefined && (state.full || steps.length >= 80)) { state.truncated = true; return; }
  if (state.clean) {
    if (index !== undefined) {
      const previous = steps[index];
      state.remaining += size(previous);
      Object.assign(step, previous, { status: step.status });
    }
    for (const [key, raw, limit] of [
      ["command", index === undefined && rawCommand, 4096], ["output", !started && rawOutput, 8192],
    ]) {
      if (typeof raw !== "string" || (key === "output" && !step.command)) continue;
      const text = state.clean(raw);
      const value = text.slice(0, limit).toWellFormed();
      if (key === "command" && !value.trim()) continue;
      step[key] = value;
      if (text.length > limit) step.truncated = true;
    }
    if (size(step) > state.remaining) {
      state.truncated = state.full = true;
      if (index === undefined) return;
      delete step.output;
      step.truncated = true;
    }
    state.remaining -= size(step);
    state.version++;
    if (started) state.pending.set(id, steps.length);
    else state.pending.delete(id);
  }
  if (!started) seen.add(id);
  steps[index ?? steps.length] = step;
}

function collect(state, lines) {
  for (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === "turn.completed") {
      state.usage = totals(event.usage);
      continue;
    }
    if (event?.type === "result" && event.usage) {
      const rawInput = event.usage.input_tokens;
      const cacheRead = event.usage.cache_read_input_tokens ?? event.usage.cached_input_tokens ?? 0;
      const cacheCreate = event.usage.cache_creation_input_tokens ?? 0;
      const claudeSplit = event.usage.cache_read_input_tokens !== undefined || event.usage.cache_creation_input_tokens !== undefined;
      const totalInput = claudeSplit && Number.isSafeInteger(rawInput) && Number.isSafeInteger(cacheRead) && Number.isSafeInteger(cacheCreate)
        ? rawInput + cacheRead + cacheCreate : rawInput;
      const usage = totals({
        input_tokens: totalInput,
        cached_input_tokens: cacheRead,
        output_tokens: event.usage.output_tokens,
      });
      if (usage) state.usage = usage;
      continue;
    }
    // Claude stream-json assistant tool calls and text updates.
    if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
      const messageId = typeof event.message.id === "string" ? event.message.id : String(state.steps.length);
      for (const [blockIndex, block] of event.message.content.entries()) {
        if (block?.type === "tool_use" && typeof block.id === "string") {
          const step = { ...describeClaudeTool(block.name, block.input), status: state.clean ? "running" : "completed" };
          appendStep(state, block.id, step, claudeToolCommand(block.name, block.input), undefined, Boolean(state.clean));
        } else if (state.clean && block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
          appendStep(state, `claude-msg:${messageId}:${blockIndex}`, { tool: "agent", status: "completed" }, block.text.trim(), undefined, false);
        }
      }
      continue;
    }
    // Claude stream-json tool results completing earlier tool_use blocks.
    if (event?.type === "user" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        const status = block.is_error ? "failed" : "completed";
        const output = claudeToolOutput(block.content);
        appendStep(state, block.tool_use_id, { tool: "shell", status }, undefined, output, false);
      }
      continue;
    }
    const item = event?.item;
    if (state.clean && event?.type === "item.completed" && item?.type === "agent_message" &&
        typeof item.text === "string" && item.text.trim()) {
      const id = typeof item.id === "string" && item.id ? item.id : `agent-msg:${state.steps.length}`;
      appendStep(state, id, { tool: "agent", status: "completed" }, item.text.trim(), undefined, false);
      continue;
    }
    const started = !!state.clean && event?.type === "item.started";
    if ((!started && event?.type !== "item.completed") || item?.type !== "command_execution") continue;
    const step = started ? { ...describe(item.command), status: "running" } : completedCommand(item);
    if (!step) continue;
    appendStep(state, item.id, step, item.command, item.aggregated_output, started);
  }
}

function appendActivity(result, { steps, usage, truncated }) {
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

function liveState(secrets) {
  return { seen: new Set(), pending: new Map(), version: 0, steps: [], truncated: false,
    clean: activityText(secrets), remaining: 191 * 1024 };
}

export function reviewActivityResult(result, head, tail, secrets) {
  const state = secrets ? liveState(secrets) : { seen: new Set(), steps: [] };
  state.truncated = tail !== undefined;
  const first = head.split("\n");
  if (state.truncated) first.pop();
  collect(state, state.truncated ? first.concat(tail.split("\n").slice(1)) : first);
  return appendActivity(result, state);
}

// A single reader owns a bounded byte cursor. A trailing split UTF-8 sequence
// stays in the carry buffer until a complete JSONL frame arrives.
export function liveReviewActivity(output, post, secrets) {
  const state = liveState(secrets);
  const limit = 32 * 1024 * 1024;
  let offset = 0, inode, skip = false, carry = Buffer.alloc(0);
  let reading, sending, acknowledged = 0;
  const end = new AbortController();

  async function read(final) {
    const file = await open(output + "/stdout.jsonl", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || info.nlink !== 1 ||
          info.size < offset || (inode !== undefined && inode !== info.ino)) throw new Error("Invalid activity file");
      inode = info.ino;
      const until = Math.min(info.size, limit, final ? limit : offset + windowBytes);
      while (offset < until) {
        const bytes = Buffer.alloc(Math.min(windowBytes, until - offset));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
        if (!bytesRead) throw new Error("Activity read stalled");
        const data = Buffer.concat([carry, bytes.subarray(0, bytesRead)]);
        offset += bytesRead;
        const frameEnd = data.lastIndexOf(10) + 1;
        if (frameEnd) {
          const start = skip ? data.indexOf(10) + 1 : 0;
          collect(state, data.toString("utf8", start, frameEnd).split("\n"));
          skip = false;
        }
        carry = data.subarray(frameEnd);
        if (carry.length > windowBytes) {
          skip = state.truncated = true;
          carry = Buffer.alloc(0);
        }
      }
      if (final && info.size <= limit && !skip && carry.length) collect(state, [carry.toString("utf8")]);
      if (final && info.size > limit) {
        state.truncated = true;
        const tail = Buffer.alloc(windowBytes);
        const { bytesRead } = await file.read(tail, 0, windowBytes, info.size - windowBytes);
        collect(state, tail.toString("utf8", 0, bytesRead).split("\n").slice(1));
      }
    } finally { await file.close(); }
  }
  return {
    tick() {
      if (end.signal.aborted || reading) return;
      reading = read(false).then(() => {
        if (end.signal.aborted || sending || state.version <= acknowledged) return;
        const snapshot = state.steps.slice(), version = state.version;
        sending = Promise.resolve().then(() => post({ steps: snapshot }, end.signal))
          .then(ok => { if (ok) acknowledged = version; })
          .catch(() => undefined).finally(() => { sending = undefined; });
      }).catch(() => undefined).finally(() => { reading = undefined; });
    },
    stop() { end.abort(); },
    async flush() {
      end.abort();
      await reading;
      await sending;
      await read(true).catch(() => undefined);
      for (const index of state.pending.values()) {
        state.steps[index] = { ...state.steps[index], status: "failed", truncated: true };
      }
      if (!state.steps.length && !state.usage && !state.truncated) return;
      const payload = {
        steps: state.steps.slice(),
        ...(state.usage && { usage: state.usage }),
        ...(state.truncated && { truncated: true }),
      };
      if (Buffer.byteLength(JSON.stringify(payload)) > 190 * 1024) {
        payload.steps = payload.steps.map(({ command: _command, output: _output, ...rest }) => rest);
        payload.truncated = true;
      }
      await post(payload, AbortSignal.timeout(3000)).catch(() => undefined);
    },
    async finish(result) {
      end.abort();
      await reading;
      await read(true);
      for (const index of state.pending.values()) {
        state.steps[index] = { ...state.steps[index], status: "failed", truncated: true };
      }
      return appendActivity(result, state);
    },
  };
}

// No inference from model events, stderr or old Runners without this file.
export async function readReviewStore(output) {
  const file = await open(output + "/review-store.status", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || info.nlink !== 1 || !info.size || info.size > 32) return;
    const bytes = Buffer.alloc(33);
    if ((await file.read(bytes)).bytesRead !== info.size) return;
    const line = bytes.toString("utf8", 0, info.size);
    if (/^(unmounted|unavailable|skipped|scratch)\n$/.test(line)) return { state: line.slice(0, -1) };
    const match = /^exit:(0|[1-9][0-9]{0,2})\n$/.exec(line);
    if (match && Number(match[1]) <= 255) return { state: "exit", exitCode: Number(match[1]) };
  } finally { await file.close(); }
}
