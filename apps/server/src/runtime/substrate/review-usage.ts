import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

const MAX_FRAME_LENGTH = 4 * 1024 * 1024;
const terminalEvents = new Set(["response.completed", "response.incomplete", "response.failed"]);
const terminalStatuses = new Set(["completed", "incomplete", "failed"]);
const responseId = /^resp_[a-zA-Z0-9_-]{1,160}$/;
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

function modelUsage(text: string, sse: boolean): ReviewModelUsage | ReviewUsageMiss | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return sse && text === "[DONE]" ? undefined : "invalid_json"; }
  const payload = record(parsed);
  if (!payload) return "invalid_response";
  if (sse && (typeof payload.type !== "string" || !terminalEvents.has(payload.type))) return;
  const result = sse ? record(payload.response) : payload;
  if (!result) return "invalid_response";
  if (typeof result.id !== "string") return "response_id_missing";
  if (!responseId.test(result.id)) return "response_id_format";
  if (!sse && (typeof result.status !== "string" || !terminalStatuses.has(result.status))) return;
  const usage = record(result.usage);
  if (!usage) return "usage_missing";
  const inputTokens = tokens(usage.input_tokens);
  const outputTokens = tokens(usage.output_tokens);
  const cachedInputTokens = tokens(record(usage.input_tokens_details)?.cached_tokens ?? 0);
  if (inputTokens === undefined || outputTokens === undefined || cachedInputTokens === undefined || cachedInputTokens > inputTokens) return "token_counts";
  const totalTokens = inputTokens + outputTokens;
  if (usage.total_tokens !== undefined && usage.total_tokens !== totalTokens) return "total_mismatch";
  const model = typeof result.model === "string" && modelId.test(result.model) ? result.model : undefined;
  return { responseId: result.id, model, inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

/** Observe only provider-terminal usage; relay every original response byte. */
export function observeReviewModelUsage<T extends Uint8Array>(
  sse: boolean,
  recordUsage: (usage: ReviewModelUsage) => Promise<void>,
  onMiss?: (reason: ReviewUsageMiss) => void,
) {
  const decoder = new TextDecoder();
  let buffer = "";
  let skipFrame = false;
  let firstMiss: ReviewUsageMiss | undefined;
  let observed = false;
  const accept = async (text: string) => {
    const usage = modelUsage(text, sse);
    if (typeof usage === "string") firstMiss ??= usage;
    else if (usage) {
      observed = true;
      await recordUsage(usage);
    }
  };
  const ingest = async (text: string, flush = false) => {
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
          const data = frame.split(/\r?\n/u).flatMap(line => line.startsWith("data:") ? [line.slice(5).replace(/^ /u, "")] : []).join("\n");
          if (data) await accept(data);
        } else firstMiss ??= "frame_limit";
        skipFrame = false;
        offset = end + delimiter[0].length;
      }
      if (offset) buffer = buffer.slice(offset);
    }
    if (buffer.length > MAX_FRAME_LENGTH) {
      firstMiss ??= "frame_limit";
      skipFrame = true;
      buffer = sse ? buffer.slice(-3) : "";
    }
    if (flush && !sse && !skipFrame) await accept(buffer);
  };
  return new TransformStream<T, T>({
    async transform(chunk, controller) {
      if (sse || !skipFrame) await ingest(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    async flush() {
      await ingest(decoder.decode(), true);
      if (!observed) onMiss?.(firstMiss ?? "no_terminal");
    },
  });
}

export async function writeReviewModelUsage(
  db: Pick<PrismaClient, "task" | "tokenUsageEvent">,
  binding: { taskId: string; model: string; project: { id: number; pathWithNamespace: string } },
  usage: ReviewModelUsage,
): Promise<void> {
  const task = await db.task.findUnique({ where: { id: binding.taskId }, select: {
    id: true, projectId: true, projectPath: true, agent: true, triggerActorJson: true,
  } });
  if (!task || task.agent !== "codex" || task.projectId !== binding.project.id ||
      task.projectPath !== binding.project.pathWithNamespace) return;
  const username = record(task.triggerActorJson)?.username;
  // TokenUsageEvent has a unique (logId, frameIndex); no raw provider response or new ledger is needed.
  const logId = "substrate-responses-" + createHash("sha256").update(JSON.stringify([task.id, usage.responseId])).digest("hex");
  await db.tokenUsageEvent.createMany({ skipDuplicates: true, data: {
    logId, frameIndex: 0, taskId: task.id, projectId: task.projectId, projectPath: task.projectPath, agent: task.agent,
    ...(typeof username === "string" ? { triggerActorUsername: username } : {}),
    model: usage.model ?? binding.model, timestamp: new Date(),
    inputTokens: BigInt(usage.inputTokens), outputTokens: BigInt(usage.outputTokens),
    cachedInputTokens: BigInt(usage.cachedInputTokens), totalTokens: BigInt(usage.totalTokens),
  } });
}
