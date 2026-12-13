import { z } from "zod";
import { responseId, strictResponseEvent } from "../../runtime/substrate/review-usage.ts";

const wireLimit = 1024 * 1024;
const index = z.number().int().nonnegative();
const itemId = z.string().regex(/^msg_[A-Za-z0-9_-]{1,160}$/);
const text = z.string().max(24_000);
const output = z.object({ type: z.literal("output_text"), text, annotations: z.tuple([]).optional() });
const message = z.object({ id: itemId.optional(), type: z.literal("message"), role: z.literal("assistant"),
  phase: z.enum(["final_answer", "commentary"]).nullish(), status: z.literal("completed").optional(), content: z.tuple([output]) });
const added = message.extend({ status: z.literal("in_progress").optional(), content: z.tuple([]) });
const reasoning = z.object({ type: z.literal("reasoning") });
const envelope = z.object({
  id: z.string().regex(responseId), model: z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/).optional(),
  object: z.literal("response").optional(), store: z.literal(false).optional(),
  tools: z.tuple([]).optional(), previous_response_id: z.null().optional(),
});
const created = envelope.extend({ status: z.enum(["in_progress", "completed"]).optional(), output: z.tuple([]).optional() });
const completed = envelope.extend({ status: z.literal("completed").optional(), end_turn: z.literal(true).optional(),
  output: z.array(z.union([reasoning, message])).optional() });
const event = z.object({ type: z.string(), response: z.unknown(), item: z.unknown(), output_index: index.optional(),
  item_id: z.string().optional(), content_index: index.optional(), part: z.unknown(), delta: z.unknown(), text: z.unknown() });

/** Never search a generic body for a usable fragment. Only project the actual
 * message events after validating the entire response, including the tail. */
function project(wire: string, secrets: string[]) {
  const frames = wire.split(/\r?\n\r?\n/);
  if (frames.length > 16_384 || frames.pop() !== "") return;
  const safe: string[] = [];
  let start: z.infer<typeof created> | undefined;
  let pending: z.infer<typeof added> | undefined;
  let answer: z.infer<typeof message> | undefined;
  let position: number | undefined;
  let chunks: string | undefined;
  let finalText: string | undefined;
  let complete = false;
  let done = false;
  for (const raw of frames) {
    if (!raw) continue;
    const lines = raw.split(/\r?\n/);
    const expected = strictResponseEvent(lines);
    if (expected === undefined || done) return;
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data && lines.every(line => line.startsWith(":"))) continue;
    if (complete && data === "[DONE]" && !expected) { done = true; continue; }
    if (complete || !data) return;
    const value = JSON.parse(data, (key, value: unknown) => {
      if (value != null && /^(?:error|incomplete_details|authorization|headers|access_?token|refresh_?token|api_?key|password|secret)$/i.test(key)) {
        throw new Error("Unsupported private response");
      }
      if (key === "type" && typeof value === "string" && (value.endsWith("_call") || value === "error")) throw new Error("Invalid type");
      if (typeof value === "string" && secrets.some(secret => value.includes(secret))) throw new Error("Invalid response");
      return value;
    });
    const frame = event.parse(value);
    const { type } = frame;
    if (expected && type !== expected) return;
    const keep = (fields: object) => safe.push("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    if (type === "codex.response.metadata") continue;
    if (type === "response.created") {
      if (start || answer || pending) return;
      start = created.parse(frame.response);
      keep({ response: start });
      continue;
    }
    if (type === "response.in_progress") {
      if (!start || created.parse(frame.response).id !== start.id) return;
      continue;
    }
    if (/^response\.reasoning_(?:summary_(?:text|part)|text)\.(?:added|delta|done)$/.test(type)) continue;
    if (type === "response.completed") {
      const end = completed.parse(frame.response);
      if (!answer || (start && end.id !== start.id) || (start?.model && end.model && end.model !== start.model)) return;
      if (end.output) {
        const replies = end.output.filter(item => item.type === "message" && item.phase !== "commentary");
        const reply = replies[0];
        if (replies.length !== 1 || reply?.type !== "message" || reply.id !== answer.id ||
            reply.content[0].text !== answer.content[0].text) return;
      }
      keep({ response: { ...end, output: end.output ? [answer] : undefined } });
      complete = true;
      continue;
    }
    if (answer) return;
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      if (reasoning.safeParse(frame.item).success) continue;
      if (type === "response.output_item.added") {
        if (pending) return;
        pending = added.parse(frame.item);
        position = frame.output_index;
      } else {
        const item = message.parse(frame.item);
        const body = item.content[0].text;
        if (!body.trim() || (pending && (pending.id !== item.id || frame.output_index !== position ||
            (pending.phase && pending.phase !== item.phase))) ||
            (chunks !== undefined && chunks !== body) || (finalText !== undefined && finalText !== body)) return;
        if (item.phase === "commentary") {
          pending = position = chunks = finalText = undefined;
          continue;
        }
        answer = item;
        if (pending) safe.push("event: response.output_item.added\ndata: " +
          JSON.stringify({ type: "response.output_item.added", output_index: position, item: pending }) + "\n\n");
        keep({ output_index: frame.output_index, item: answer });
      }
      continue;
    }
    if (!pending || frame.item_id !== pending.id || frame.output_index !== position || frame.content_index !== 0) return;
    if (type === "response.output_text.delta") {
      if (finalText !== undefined) return;
      chunks = (chunks ?? "") + text.parse(frame.delta);
      if (chunks.length > 24_000) return;
    } else if (type === "response.output_text.done" || type === "response.content_part.done") {
      const body = type === "response.output_text.done" ? text.parse(frame.text) : output.parse(frame.part).text;
      if (finalText !== undefined && body !== finalText) return;
      finalText = body;
    } else if (type !== "response.content_part.added" || output.parse(frame.part).text !== "") return;
  }
  if (complete) return safe.join("");
}

export async function normalizePrivateQuestionStream(body: ReadableStream<Uint8Array>, signal: AbortSignal, headers: Headers) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const buffer = Buffer.alloc(wireLimit);
    let length = 0;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.length > wireLimit) { cancel(); return; }
      buffer.set(chunk.value, length);
      length += chunk.value.length;
    }
    signal.throwIfAborted();
    const secrets = [headers.get("authorization")?.slice(7), headers.get("chatgpt-account-id")].filter((s): s is string => !!s);
    const result = project(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)), secrets);
    if (result && Buffer.byteLength(result) <= wireLimit) return new Response(result).body!;
  } catch { return; }
  finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
