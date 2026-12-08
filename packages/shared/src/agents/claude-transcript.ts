import type { AgentTranscriptItem } from "../agent-transcript.ts";
import { stripAnsi } from "../ansi.ts";
import { compactJsonPreview, isRecord, splitCommandInput, stringValue } from "../transcript-format.ts";

/**
 * Text of a `thinking` block that arrived with only its signature (Claude
 * behind a custom base URL). Exported so the renderer can recognise it
 * without duplicating the literal.
 */
export const HIDDEN_REASONING = "（推理内容已隐藏）";

/**
 * Claude stream-json frames whose `message.content` is not prose: a
 * `thinking` block, a `tool_use` call, or the `tool_result` the harness echoes
 * back as a `user` frame. `conversationalText` only reads `text` parts, so
 * without this every tool round-trip rendered as two raw JSON blobs — the
 * whole review transcript was unreadable.
 *
 * `tool_use.id` and `tool_result.tool_use_id` are the same id, so the pair is
 * emitted as started/completed lifecycle frames and `reduceLifecycleItems`
 * folds them into one tool row, exactly as Codex's item.started/completed.
 * Block priority when a frame carries several: `tool_use` > `tool_result` >
 * `text` (handed to `conversationalText`) > `thinking`. The tool call owns the
 * lifecycle identity and a preamble `text` folds into its input preview; a
 * `thinking` block only surfaces when nothing else in the frame would, so a
 * thinking + text frame still renders the text. Claude emits one block per
 * frame in practice; this ordering is the bounded fallback for when it does not.
 */
export function claudeContentBlockItem(
  event: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  if (type !== "assistant" && type !== "user") {
    return undefined;
  }
  const message = isRecord(event.message) ? event.message : undefined;
  const content = message && Array.isArray(message.content) ? message.content : undefined;
  if (!content) {
    return undefined;
  }
  const blocks = content.filter(isRecord);
  const typed = (wanted: string) => blocks.find((block) => stringValue(block.type) === wanted);
  const preamble = blocks
    .flatMap((block) => (stringValue(block.type) === "text" ? [stringValue(block.text)?.trim() ?? ""] : []))
    .filter(Boolean)
    .join("\n");
  const toolUse = typed("tool_use");
  const toolResult = typed("tool_result");
  const thinking = typed("thinking") ?? typed("redacted_thinking");
  const ordered = [toolUse, toolResult, ...(preamble ? [] : [thinking])].filter((block) => block !== undefined);
  for (const block of ordered) {
    const blockType = stringValue(block.type);
    if (blockType === "thinking" || blockType === "redacted_thinking") {
      // Behind a third-party base URL Claude ships the block with only its
      // signature and an empty `thinking`; the row still marks that the model
      // deliberated, which is what the reader scanning the transcript needs.
      const text = stringValue(block.thinking)?.trim() || HIDDEN_REASONING;
      return { kind: "reasoning", text, timestamp };
    }
    if (blockType === "tool_use") {
      const id = stringValue(block.id);
      const tool = stringValue(block.name) ?? "tool_call";
      const { command, rest } = splitCommandInput(tool, block.input);
      return {
        kind: "tool",
        title: tool,
        tool,
        provider: undefined,
        input: [preamble, compactJsonPreview(rest)].filter(Boolean).join("\n") || undefined,
        ...(command ? { command } : {}),
        output: "",
        status: "running",
        timestamp,
        durationMs: undefined,
        ...(id ? { id, lifecycle: "started" as const } : {}),
      };
    }
    if (blockType === "tool_result") {
      const id = stringValue(block.tool_use_id);
      const failed = block.is_error === true;
      // No title/tool here: the placeholder would overwrite the real name
      // from the paired `tool_use` frame during lifecycle merge. Both fields
      // are required by the type, so they go in as empty strings, which the
      // merge treats as "not carried".
      return {
        kind: "tool",
        title: "",
        tool: "",
        provider: undefined,
        input: undefined,
        output: stripAnsi(toolResultText(block.content)),
        status: failed ? "failed" : "succeeded",
        timestamp,
        durationMs: undefined,
        ...(id ? { id, lifecycle: "completed" as const } : {}),
      };
    }
  }
  return undefined;
}

/** `tool_result.content` is a string or a list of `{type:"text",text}` parts. */
function toolResultText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .flatMap((part) => (isRecord(part) ? [stringValue(part.text) ?? ""] : typeof part === "string" ? [part] : []))
    .filter(Boolean)
    .join("\n");
}
