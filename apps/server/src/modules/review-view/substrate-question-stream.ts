import { z } from "zod";
import { responseId, strictResponseEvent } from "../../runtime/substrate/review-usage.ts";

export type ProjectionFailure =
  | "transport" | "limit" | "encoding" | "truncated" | "framing" | "tail" | "syntax" | "event" | "event_mismatch"
  | "header_shape" | "header_scope" | "provider_error" | "protected" | "echo" | "tool" | "control"
  | "chain" | "stored" | "state" | "identity" | "model" | "envelope" | "order" | "output_shape" | "output_mismatch"
  | "addition" | "message" | "message_reference" | "fragment_reference" | "fragment" | "text_mismatch" | "no_answer";

class Rejected extends Error {
  constructor(readonly category: ProjectionFailure) { super(); }
}
function reject(category: ProjectionFailure): never { throw new Rejected(category); }

const wireLimit = 1024 * 1024;
const model = z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/);
const index = z.number().int().nonnegative();
const sequence = index.max(Number.MAX_SAFE_INTEGER);
const itemId = z.string().regex(/^msg_[A-Za-z0-9_-]{1,160}$/);
const text = z.string().max(24_000);
const output = z.object({ type: z.literal("output_text"), text, annotations: z.tuple([]).optional() });
const message = z.object({ id: itemId.optional(), type: z.literal("message"), role: z.literal("assistant"),
  phase: z.enum(["final_answer", "commentary"]).nullish(), status: z.literal("completed").optional(), content: z.tuple([output]) });
const added = message.extend({ status: z.literal("in_progress").optional(), content: z.tuple([]) });
const reasoning = z.object({ type: z.literal("reasoning") });
const envelope = z.object({
  id: z.string().regex(responseId), model: model.optional(),
  object: z.literal("response").optional(), store: z.literal(false).optional(),
  tools: z.tuple([]).optional(), previous_response_id: z.null().optional(),
});
const created = envelope.extend({ status: z.enum(["in_progress", "completed"]).optional(), output: z.tuple([]).optional() });
const completed = envelope.extend({ status: z.literal("completed").optional(), end_turn: z.literal(true).optional(),
  output: z.array(z.union([reasoning, message])).optional() });
const event = z.object({ type: z.string(), response: z.unknown(), item: z.unknown(), output_index: index.optional(),
  item_id: z.string().optional(), content_index: index.optional(), part: z.unknown(), delta: z.unknown(), text: z.unknown(),
  sequence_number: z.unknown() });

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown, fallback: ProjectionFailure): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  switch (result.error.issues[0]?.path[0]) {
    case "id": return reject("identity");
    case "tools": return reject("tool");
    case "store": return reject("stored");
    case "previous_response_id": return reject("chain");
    case "end_turn": case "status": return reject("state");
    case "model": return reject("model");
    case "output": return reject("output_shape");
    default: return reject(fallback);
  }
}

const control = z.object({
  response_id: z.string().regex(responseId).optional(),
  metadata: z.record(z.unknown()).optional(),
  sequence_number: index.optional(),
});

function readFrame(data: string, secrets: string[]) {
  // Codex 0.174 codex-api/src/sse/responses.rs reads OpenAI-Model at
  // response.headers or on metadata events. Neither is sent to the CLI here.
  const owners: unknown[] = [];
  const value = JSON.parse(data, function(this: unknown, key, field: unknown) {
    if (field != null && /^(?:error|incomplete_details)$/i.test(key)) reject("provider_error");
    if (field != null && /^(?:authorization|access_?token|refresh_?token|api_?key|password|secret)$/i.test(key)) reject("protected");
    if (field != null && /^headers$/i.test(key)) {
      if (key !== "headers" || typeof field !== "object" || Array.isArray(field)) reject("header_shape");
      const entries = Object.entries(field);
      if (entries.length !== 1 || entries[0]?.[0].toLowerCase() !== "openai-model" ||
          !model.safeParse(entries[0][1]).success) reject("header_shape");
      owners.push(this);
      return undefined;
    }
    if (key === "type" && typeof field === "string") {
      if (field.endsWith("_call")) reject("tool");
      if (field === "error") reject("provider_error");
    }
    if (typeof field === "string" && secrets.some(secret => field.includes(secret))) reject("echo");
    return field;
  });
  const frame = parse(event, value, "event");
  const metadata = frame.type === "codex.response.metadata" || frame.type === "response.metadata";
  for (const owner of owners) {
    if ((metadata && owner === value) || (owner === frame.response &&
        ["response.created", "response.in_progress", "response.completed"].includes(frame.type))) continue;
    reject("header_scope");
  }
  if (metadata && (frame.item !== undefined || frame.response !== undefined || frame.part !== undefined ||
      frame.delta !== undefined || frame.text !== undefined)) reject("control");
  return { frame, metadataId: metadata ? parse(control, value, "control").response_id : undefined };
}

/** Never search a generic body for a usable fragment. Only project the actual
 * message events after validating the entire response, including the tail. */
function project(wire: string, secrets: string[]) {
  const frames = wire.split(/\r?\n\r?\n/);
  if (frames.length > 16_384) reject("limit");
  if (frames.pop() !== "") reject("truncated");
  const safe: string[] = [];
  let start: z.infer<typeof created> | undefined;
  let pending: z.infer<typeof added> | undefined;
  let answer: z.infer<typeof message> | undefined;
  let position: number | undefined;
  let chunks: string | undefined;
  const fragments = new Map<number, string>();
  let finalText: string | undefined;
  let metadataId: string | undefined;
  let complete = false;
  let done = false;
  for (const raw of frames) {
    if (!raw) continue;
    const lines = raw.split(/\r?\n/);
    const expected = strictResponseEvent(lines);
    if (expected === undefined) reject("framing");
    if (done) reject("tail");
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data && lines.every(line => line.startsWith(":"))) continue;
    if (complete && data === "[DONE]" && !expected) { done = true; continue; }
    if (complete || !data) reject("tail");
    const { frame, metadataId: id } = readFrame(data, secrets);
    const { type } = frame;
    if (expected && type !== expected) reject("event_mismatch");
    const keep = (fields: object) => safe.push("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    if (type === "codex.response.metadata" || type === "response.metadata") {
      if (id && metadataId && metadataId !== id) reject("identity");
      metadataId ??= id;
      continue;
    }
    if (type === "response.created") {
      if (start || answer || pending) reject("order");
      start = parse(created, frame.response, "envelope");
      keep({ response: start });
      continue;
    }
    if (type === "response.in_progress") {
      if (!start || parse(created, frame.response, "envelope").id !== start.id) reject("identity");
      continue;
    }
    if (/^response\.reasoning_(?:summary_(?:text|part)|text)\.(?:added|delta|done)$/.test(type)) continue;
    if (type === "response.completed") {
      const end = parse(completed, frame.response, "envelope");
      if (!answer) reject("no_answer");
      if ((start && end.id !== start.id) || (metadataId && end.id !== metadataId)) reject("identity");
      if (start?.model && end.model && end.model !== start.model) reject("model");
      if (end.output) {
        const replies = end.output.filter(item => item.type === "message" && item.phase !== "commentary");
        const reply = replies[0];
        if (replies.length !== 1 || reply?.type !== "message" || reply.id !== answer.id ||
            reply.content[0].text !== answer.content[0].text) reject("output_mismatch");
      }
      keep({ response: { ...end, output: end.output ? [answer] : undefined } });
      complete = true;
      continue;
    }
    if (answer) reject("order");
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      if (reasoning.safeParse(frame.item).success) continue;
      if (type === "response.output_item.added") {
        if (pending) reject("order");
        pending = parse(added, frame.item, "addition");
        position = frame.output_index;
      } else {
        const item = parse(message, frame.item, "message");
        const body = item.content[0].text;
        if (!body.trim()) reject("no_answer");
        if (pending && (pending.id !== item.id || frame.output_index !== position ||
            (pending.phase && pending.phase !== item.phase))) reject("message_reference");
        if ((chunks !== undefined && chunks !== body) || (finalText !== undefined && finalText !== body)) reject("text_mismatch");
        if (item.phase === "commentary") {
          pending = position = chunks = finalText = undefined;
          fragments.clear();
          continue;
        }
        answer = item;
        if (pending) safe.push("event: response.output_item.added\ndata: " +
          JSON.stringify({ type: "response.output_item.added", output_index: position, item: pending }) + "\n\n");
        keep({ output_index: frame.output_index, item: answer });
      }
      continue;
    }
    if (!["response.output_text.delta", "response.output_text.done", "response.content_part.done",
      "response.content_part.added"].includes(type)) reject("event");
    if (!pending || frame.item_id !== pending.id || frame.output_index !== position || frame.content_index !== 0) reject("fragment_reference");
    if (type === "response.output_text.delta") {
      if (finalText !== undefined) reject("order");
      const delta = parse(text, frame.delta, "fragment");
      // Only an exact replay with a provider sequence number is identifiable.
      // Equal words at different positions are still part of the final answer.
      if (frame.sequence_number !== undefined) {
        const number = parse(sequence, frame.sequence_number, "fragment");
        const seen = fragments.get(number);
        if (seen !== undefined) {
          if (seen !== data) reject("text_mismatch");
          continue;
        }
        fragments.set(number, data);
      }
      chunks = (chunks ?? "") + delta;
      if (chunks.length > 24_000) reject("limit");
    } else if (type === "response.output_text.done" || type === "response.content_part.done") {
      const body = type === "response.output_text.done" ? parse(text, frame.text, "fragment") : parse(output, frame.part, "fragment").text;
      if (finalText !== undefined && body !== finalText) reject("text_mismatch");
      finalText = body;
    } else if (parse(output, frame.part, "fragment").text !== "") reject("fragment");
  }
  if (!complete) reject("truncated");
  return safe.join("");
}

export async function normalizePrivateQuestionStream(body: ReadableStream<Uint8Array>, signal: AbortSignal, headers: Headers,
  rejected?: (failure: ProjectionFailure) => void) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let fallback: ProjectionFailure = "transport";
  try {
    const buffer = Buffer.alloc(wireLimit);
    let length = 0;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.length > wireLimit) { cancel(); reject("limit"); }
      buffer.set(chunk.value, length);
      length += chunk.value.length;
    }
    signal.throwIfAborted();
    const secrets = [headers.get("authorization")?.slice(7), headers.get("chatgpt-account-id")].filter((s): s is string => !!s);
    fallback = "encoding";
    const wire = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    fallback = "syntax";
    const result = project(wire, secrets);
    if (Buffer.byteLength(result) > wireLimit) reject("limit");
    return new Response(result).body!;
  } catch (error) {
    rejected?.(error instanceof Rejected ? error.category : fallback);
    return;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
