import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { REVIEW_VIEW_COMPARE_TOKEN_PHASE } from "@ci-agent/shared";

const MAX_FRAME_LENGTH = 4 * 1024 * 1024;
const terminalStatuses = new Set(["completed", "incomplete", "failed", "cancelled"]);
const terminalEvents = new Set([...terminalStatuses].map(status => `response.${status}`));
export const responseId = /^resp_[a-zA-Z0-9_-]{1,160}$/;
const modelId = /^[a-zA-Z0-9_.:/-]{1,128}$/;

export interface ReviewModelUsage {
  responseId: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : undefined;
}

export type ReviewUsageMiss = "no_terminal" | "invalid_json" | "invalid_response" | "response_id_missing" | "response_id_format"
  | "usage_missing" | "token_counts" | "total_mismatch" | "frame_limit";

function modelUsage(text: string, sse: boolean, expectedEvent: string | undefined,
  identify: (id: string) => void): { snapshot: ReviewModelUsage; progress: boolean; completed: boolean } | ReviewUsageMiss | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return sse && text === "[DONE]" ? undefined : "invalid_json"; }
  const payload = record(parsed);
  if (!payload) return "invalid_response";
  // Codex may precede a Responses terminal frame with its own metadata event.
  // This control event never contributes usage, even if it carries a response.
  if (expectedEvent !== undefined && (typeof payload.type !== "string"
    || (!payload.type.startsWith("response.") && payload.type !== "codex.response.metadata")
    || (expectedEvent !== "" && expectedEvent !== payload.type))) return "invalid_response";
  // Only a typed provider SSE response may contribute an intermediate snapshot.
  // Keep the generic-media fallback restricted to complete terminal events.
  const progress = sse && expectedEvent === undefined && payload.type === "response.in_progress";
  if (sse && !progress && (typeof payload.type !== "string" || !terminalEvents.has(payload.type))) return;
  const result = sse ? record(payload.response) : payload;
  if (!result) return "invalid_response";
  if (typeof result.id !== "string") return "response_id_missing";
  if (!responseId.test(result.id)) return "response_id_format";
  if (!sse && (typeof result.status !== "string" || !terminalStatuses.has(result.status))) return;
  identify(result.id);
  if (progress && result.usage == null) return;
  const usage = record(result.usage);
  if (!usage) return "usage_missing";
  const inputTokens = tokens(usage.input_tokens);
  const outputTokens = tokens(usage.output_tokens);
  const cachedInputTokens = tokens(record(usage.input_tokens_details)?.cached_tokens ?? 0);
  if (inputTokens === undefined || outputTokens === undefined || cachedInputTokens === undefined || cachedInputTokens > inputTokens) return "token_counts";
  const totalTokens = inputTokens + outputTokens;
  if (usage.total_tokens !== undefined && usage.total_tokens !== totalTokens) return "total_mismatch";
  const model = typeof result.model === "string" && modelId.test(result.model) ? result.model : undefined;
  const snapshot = { responseId: result.id, model, inputTokens, outputTokens, cachedInputTokens, totalTokens };
  return { snapshot, progress, completed: sse ? payload.type === "response.completed" : result.status === "completed" };
}

/** Syntax only. Consumers decide which events are safe to accept. */
export function strictResponseEvent(lines: string[]): string | undefined {
  const events = lines.filter(line => line.startsWith("event:"));
  if (events.length > 1 || lines.some(line => !/^(?:data:|event:|id:|retry:\s*\d+$|:)/u.test(line))) return;
  return events[0]?.slice(6).trim() ?? "";
}

/** Relay every original byte. A terminal snapshot supersedes any in-flight usage. */
export function observeReviewModelUsage<T extends Uint8Array>(
  sse: boolean | "strict-sse",
  recordUsage: (usage: ReviewModelUsage, completed: boolean) => Promise<void>,
  onMiss?: (reason: ReviewUsageMiss, responseId?: string) => void | Promise<void>,
) {
  const decoder = new TextDecoder();
  let buffer = "";
  let skipFrame = false;
  let firstMiss: ReviewUsageMiss | undefined;
  let partial: ReviewModelUsage | undefined;
  let identified: string | undefined;
  let observed = false;
  let stopped = false;
  const reject = (reason: ReviewUsageMiss) => {
    firstMiss ??= reason;
    if (sse === "strict-sse") stopped = true;
  };
  const accept = async (text: string, event?: string) => {
    const usage = modelUsage(text, Boolean(sse), event, id => { identified = id; });
    if (typeof usage === "string") reject(usage);
    else if (usage?.progress) {
      if (!observed) partial = usage.snapshot;
    } else if (usage) {
      observed = true;
      partial = undefined;
      await recordUsage(usage.snapshot, usage.completed);
    }
  };
  const finish = async () => {
    if (observed) return;
    observed = true;
    if (partial) await recordUsage(partial, false);
    else await onMiss?.(firstMiss ?? "no_terminal", identified);
  };
  const ingest = async (text: string, flush = false) => {
    if (stopped) return;
    const bufferedLength = buffer.length;
    buffer += text;
    if (sse) {
      const delimiters = /\r?\n\r?\n/g;
      delimiters.lastIndex = Math.max(0, bufferedLength - 3);
      let offset = 0;
      for (const delimiter of buffer.matchAll(delimiters)) {
        const end = delimiter.index;
        if (!skipFrame && end - offset <= MAX_FRAME_LENGTH) {
          const frame = buffer.slice(offset, end);
          const lines = frame.split(/\r?\n/u);
          const data = lines.flatMap(line => line.startsWith("data:") ? [line.slice(5).replace(/^ /u, "")] : []).join("\n");
          if (sse === "strict-sse" && frame) {
            // Reject the whole fallback stream on an invalid frame: never search
            // arbitrary text, HTML or an error message for a later data: fragment.
            const event = strictResponseEvent(lines);
            if (event === undefined) return reject("invalid_response");
            if (data === "[DONE]") { stopped = true; return; }
            if (data) await accept(data, event);
          } else if (data) await accept(data);
        } else reject("frame_limit");
        if (stopped) return;
        skipFrame = false;
        offset = end + delimiter[0].length;
      }
      if (offset) buffer = buffer.slice(offset);
    }
    if (buffer.length > MAX_FRAME_LENGTH) {
      reject("frame_limit");
      skipFrame = true;
      buffer = sse ? buffer.slice(-3) : "";
    }
    if (flush && !sse && !skipFrame) await accept(buffer);
  };
  const transformer = {
    async transform(chunk: T, controller: TransformStreamDefaultController<T>) {
      if (sse || !skipFrame) await ingest(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    async flush() {
      await ingest(decoder.decode(), true);
      await finish();
    },
    // A downstream cancel or an upstream abort skips flush. Never parse an
    // unterminated frame in that case.
    cancel: finish,
  };
  return new TransformStream<T, T>(transformer);
}

export async function writeReviewModelUsage(
  db: Pick<PrismaClient, "task" | "tokenUsageEvent">,
  binding: { taskId: string; runId: string; model: string; credentialId?: string; project: { id: number; pathWithNamespace: string } },
  usage: ReviewModelUsage,
): Promise<void> {
  const task = await db.task.findUnique({ where: { id: binding.taskId }, select: {
    id: true, projectId: true, projectPath: true, agent: true, trigger: true, triggerActorJson: true, approvalActorJson: true,
  } });
  if (!task || task.agent !== "codex" || task.projectId !== binding.project.id ||
      task.projectPath !== binding.project.pathWithNamespace) return;
  const username = record(task.triggerActorJson)?.username;
  const usageActorGitlabUserId = record(task.approvalActorJson ?? task.triggerActorJson)?.gitlabUserId;
  // The shared stream parser also runs in clients without a Prisma runtime.
  const compare = task.trigger === "MR_REVIEW_VIEW" &&
    binding.runId === (await import("./review-receipt.ts")).substrateViewRoundRunId(task.id, "compare");
  // TokenUsageEvent has a unique (logId, frameIndex); no raw provider response or new ledger is needed.
  const logId = "substrate-responses-" + createHash("sha256").update(JSON.stringify([task.id, usage.responseId])).digest("hex");
  await db.tokenUsageEvent.createMany({ skipDuplicates: true, data: {
    logId, frameIndex: 0, taskId: task.id, projectId: task.projectId, projectPath: task.projectPath, agent: task.agent,
    source: binding.runId, ...(compare && { phase: REVIEW_VIEW_COMPARE_TOKEN_PHASE }),
    ...(binding.credentialId && {
      credentialId: binding.credentialId,
      usageActorGitlabUserId: typeof usageActorGitlabUserId === "number" ? usageActorGitlabUserId : undefined,
    }),
    ...(typeof username === "string" ? { triggerActorUsername: username } : {}),
    model: usage.model ?? binding.model, timestamp: new Date(),
    inputTokens: BigInt(usage.inputTokens), outputTokens: BigInt(usage.outputTokens),
    cachedInputTokens: BigInt(usage.cachedInputTokens), totalTokens: BigInt(usage.totalTokens),
  } });
}
