import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentLog, AgentTokenUsageTotals } from "@ci-agent/shared";

export interface PromoteCodexExecSessionInput {
  codexHome?: string;
  cwd: string;
  binding?: CodexExecSessionBinding;
  scope?: { binding: CodexExecSessionBinding; unboundSessionId?: string };
  destinationHome?: string;
}

export type PromoteCodexExecSessionResult =
  | { status: "promoted"; filePath: string; sessionId?: string; model?: string }
  | { status: "skipped"; reason: string };

export interface FindCodexExecSessionInput {
  codexHome?: string;
  cwd: string;
  binding: CodexExecSessionBinding;
}

export type FindCodexExecSessionResult =
  | { status: "found"; filePath: string; sessionId: string; usage?: AgentTokenUsageTotals }
  | { status: "skipped"; reason: string };

export interface UpdateCodexExecSessionBindingInput {
  filePath: string;
  binding: CodexExecSessionBinding;
}

export type UpdateCodexExecSessionBindingResult =
  | { status: "updated"; filePath: string; sessionId?: string }
  | { status: "skipped"; reason: string };

export interface CodexExecSessionBinding {
  sessionId?: string;
  taskId?: string;
  trigger?: string;
  target?: string;
  headSha?: string;
  generation?: number;
  projectId?: number | string;
  mergeRequestIid?: number;
  issueIid?: number;
  /** enforce 下本次运行使用的凭证；legacy 恒不写入。 */
  credentialId?: string;
}

interface CodexSessionMetaLine {
  timestamp?: string;
  type?: string;
  payload?: {
    id?: string;
    cwd?: string;
    originator?: string;
    source?: string;
    ciAgent?: CodexExecSessionBinding;
    ci_agent?: CodexExecSessionBinding;
  };
}

interface PromotableCodexSessionMetaLine extends CodexSessionMetaLine {
  payload: {
    id?: string;
    cwd: string;
    originator: string;
    source: string;
    ciAgent?: CodexExecSessionBinding;
    ci_agent?: CodexExecSessionBinding;
  };
}

export async function promoteLatestCodexExecSession(
  input: PromoteCodexExecSessionInput,
): Promise<PromoteCodexExecSessionResult> {
  if (!input.codexHome) {
    return { status: "skipped", reason: "CODEX_HOME is not configured" };
  }

  for (const { filePath } of await sessionFilesByMtime(input.codexHome)) {
    const raw = await readFile(filePath, "utf8");
    const newlineIndex = raw.indexOf("\n");
    const firstLine = newlineIndex >= 0 ? raw.slice(0, newlineIndex) : raw;
    const rest = newlineIndex >= 0 ? raw.slice(newlineIndex) : "";
    const parsed = parseSessionMeta(firstLine);
    if (!isPromotableCodexExecSession(parsed, input.cwd, input.destinationHome !== undefined)) {
      continue;
    }
    const sessionId = stringValue(parsed.payload.id);
    const scope = input.scope;
    const adoptingUnboundSession = scope?.unboundSessionId !== undefined &&
      sessionId === scope.unboundSessionId && parsed.payload.ciAgent === undefined && parsed.payload.ci_agent === undefined;
    if (scope && !adoptingUnboundSession && !bindingsMatch(sessionBinding(parsed), scope.binding, true)) {
      continue;
    }

    parsed.payload.originator = "codex-tui";
    parsed.payload.source = "cli";
    const binding = adoptingUnboundSession ? scope?.binding : input.binding;
    if (binding) {
      parsed.payload.ciAgent = compactBinding({
        ...binding,
        sessionId: binding.sessionId ?? sessionId,
      });
    }
    const outputPath = input.destinationHome
      ? path.join(input.destinationHome, path.relative(input.codexHome, filePath))
      : filePath;
    const contents = `${JSON.stringify(parsed)}${rest}`;
    if (input.destinationHome) {
      await mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      try {
        await writeFile(outputPath, contents, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } else {
      await writeFile(outputPath, contents, "utf8");
    }
    const model = codexRolloutModel(rest);
    return { status: "promoted", filePath: outputPath, sessionId, ...(model ? { model } : {}) };
  }

  return { status: "skipped", reason: `No Codex exec session found for ${input.cwd}` };
}

/** Failed batch runs may only have the thread identity recorded in their Codex JSON output. */
export function codexStartedThreadId(logs: readonly AgentLog[]): string | undefined {
  const threads = new Set<string>();
  const stdout = logs.filter((log) => log.stream === "stdout").map((log) => log.message).join("");
  for (const line of stdout.split("\n")) {
    if (!line.includes('"thread.started"')) continue;
    try {
      const event = JSON.parse(line) as unknown;
      if (isRecord(event) && event["type"] === "thread.started") {
        const threadId = stringValue(event["thread_id"]);
        if (threadId) threads.add(threadId);
      }
    } catch {
      // Plain stdout can mention the event name without containing a Codex event.
    }
  }
  return threads.size === 1 ? threads.values().next().value : undefined;
}

/**
 * The model a Codex exec run actually used. `codex exec --json` never puts it
 * on stdout — the thread/turn/item frames carry only ids, text and token
 * counts — but the rollout it writes to CODEX_HOME records it on every
 * `turn_context` line. Read from the tail: a resumed session may have changed
 * model between turns and the last turn is the one this task ran.
 */
export function codexRolloutModel(rolloutBody: string): string | undefined {
  const lines = rolloutBody.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes('"turn_context"')) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as { type?: string; payload?: { model?: unknown } };
      const model = parsed.type === "turn_context" ? parsed.payload?.model : undefined;
      if (typeof model === "string" && model) {
        return model;
      }
    } catch {
      // A torn or foreign line: keep scanning.
    }
  }
  return undefined;
}

export async function findCodexExecSession(
  input: FindCodexExecSessionInput,
): Promise<FindCodexExecSessionResult> {
  if (!input.codexHome) {
    return { status: "skipped", reason: "CODEX_HOME is not configured" };
  }

  for (const { filePath } of await sessionFilesByMtime(input.codexHome)) {
    const raw = await readFile(filePath, "utf8");
    const newlineIndex = raw.indexOf("\n");
    const firstLine = newlineIndex >= 0 ? raw.slice(0, newlineIndex) : raw;
    const parsed = parseSessionMeta(firstLine);
    const sessionId = stringValue(parsed?.payload?.id);
    if (!sessionId || parsed?.payload?.cwd !== input.cwd) {
      continue;
    }
    if (!bindingsMatch(sessionBinding(parsed), input.binding)) {
      continue;
    }
    const usage = codexResumeCounters(raw);
    return { status: "found", filePath, sessionId, ...(usage && { usage }) };
  }

  return {
    status: "skipped",
    reason: `No matching Codex exec session found for previous context in ${input.cwd}`,
  };
}

// Use the same rollout bytes already selected for resume. Never substitute an
// older count if the final counter is unavailable or incomplete.
function codexResumeCounters(raw: string): AgentTokenUsageTotals | undefined {
  if (!raw.endsWith("\n")) return;
  const lines = raw.split("\n");
  for (let i = lines.length - 2; i > 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"token_count"')) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(event) || event.type !== "event_msg" || !isRecord(event.payload) || event.payload.type !== "token_count") continue;
    const info = event.payload.info;
    if (!isRecord(info) || !isRecord(info.total_token_usage)) return;
    const { input_tokens: inputTokens, output_tokens: outputTokens, cached_input_tokens: cachedInputTokens,
      total_tokens: totalTokens, reasoning_output_tokens: reasoningOutputTokens } = info.total_token_usage;
    const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    if (!count(inputTokens) || !count(outputTokens) || !count(cachedInputTokens) || !count(totalTokens) ||
        inputTokens + outputTokens !== totalTokens || cachedInputTokens > inputTokens ||
        (reasoningOutputTokens !== undefined && !count(reasoningOutputTokens))) return;
    return { inputTokens, outputTokens, cachedInputTokens, totalTokens,
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}) };
  }
}

export async function updateCodexExecSessionBinding(
  input: UpdateCodexExecSessionBindingInput,
): Promise<UpdateCodexExecSessionBindingResult> {
  const raw = await readFile(input.filePath, "utf8");
  const newlineIndex = raw.indexOf("\n");
  const firstLine = newlineIndex >= 0 ? raw.slice(0, newlineIndex) : raw;
  const rest = newlineIndex >= 0 ? raw.slice(newlineIndex) : "";
  const parsed = parseSessionMeta(firstLine);
  if (!parsed?.payload) {
    return { status: "skipped", reason: "No Codex session metadata found" };
  }

  const sessionId = stringValue(parsed.payload.id);
  parsed.payload.ciAgent = compactBinding({
    ...input.binding,
    sessionId: input.binding.sessionId ?? sessionId,
  });
  await writeFile(input.filePath, `${JSON.stringify(parsed)}${rest}`, "utf8");
  return { status: "updated", filePath: input.filePath, sessionId };
}

async function sessionFilesByMtime(codexHome: string): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const sessionsDir = path.join(codexHome, "sessions");
  const files = await listJsonlFiles(sessionsDir).catch((error: unknown) => {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  });
  const filesByMtime = await Promise.all(files.map(async (filePath) => ({
    filePath,
    mtimeMs: (await stat(filePath)).mtimeMs,
  })));
  return filesByMtime.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

async function listJsonlFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      return listJsonlFiles(entryPath);
    }
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [entryPath] : [];
  }));
  return files.flat();
}

function parseSessionMeta(line: string): CodexSessionMetaLine | undefined {
  try {
    const parsed = JSON.parse(line) as CodexSessionMetaLine;
    return parsed.type === "session_meta" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPromotableCodexExecSession(
  meta: CodexSessionMetaLine | undefined,
  cwd: string,
  copyInteractive: boolean,
): meta is PromotableCodexSessionMetaLine {
  return meta?.payload?.cwd === cwd &&
    ((meta.payload.originator === "codex_exec" && meta.payload.source === "exec") ||
     (copyInteractive && meta.payload.originator === "codex-tui" && meta.payload.source === "cli"));
}

function sessionBinding(meta: CodexSessionMetaLine): CodexExecSessionBinding {
  return compactBinding({
    ...bindingValue(meta.payload?.ci_agent),
    ...bindingValue(meta.payload?.ciAgent),
    sessionId: stringValue(meta.payload?.id) ?? stringValue(meta.payload?.ciAgent?.sessionId) ??
      stringValue(meta.payload?.ci_agent?.sessionId),
  });
}

/**
 * 「双非空才比较」的后向兼容键集合。切 enforce 前写下的 rollout 永远不会长出这些键，
 * 严格比较会让既有 MR/Issue 的上下文永久不再复用。
 * 新增的绑定键一律先进这里，直到确认存量 rollout 都已带上该键后再移出。
 */
const OPTIONAL_MATCH_KEYS = new Set<string>(["credentialId"]);

function bindingsMatch(actual: CodexExecSessionBinding, expected: CodexExecSessionBinding, strict = false): boolean {
  const normalizedActual = compactBinding(actual);
  const normalizedExpected = compactBinding(expected);
  return Object.entries(normalizedExpected).every(([key, expectedValue]) => {
    const actualScalar = bindingScalar(normalizedActual[key as keyof CodexExecSessionBinding]);
    const expectedScalar = bindingScalar(expectedValue);
    if (!strict && OPTIONAL_MATCH_KEYS.has(key)) {
      // 与 nativeResumeBindingInvalidReason 同语义：缺键视为「未知」，不是「不同」。
      return !actualScalar || !expectedScalar || actualScalar === expectedScalar;
    }
    return actualScalar === expectedScalar;
  });
}

function bindingValue(value: unknown): CodexExecSessionBinding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return compactBinding({
    sessionId: stringValue(value["sessionId"]),
    taskId: stringValue(value["taskId"]),
    trigger: stringValue(value["trigger"]),
    target: stringValue(value["target"]),
    headSha: stringValue(value["headSha"]),
    generation: numberValue(value["generation"]),
    projectId: projectIdValue(value["projectId"]),
    mergeRequestIid: numberValue(value["mergeRequestIid"]),
    issueIid: numberValue(value["issueIid"]),
    credentialId: stringValue(value["credentialId"]),
  });
}

function compactBinding(binding: CodexExecSessionBinding): CodexExecSessionBinding {
  return Object.fromEntries(
    Object.entries(binding).filter(([, value]) => value !== undefined),
  ) as CodexExecSessionBinding;
}

function bindingScalar(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return stringValue(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function projectIdValue(value: unknown): number | string | undefined {
  return numberValue(value) ?? stringValue(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT";
}
