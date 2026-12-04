import { describe, expect, it } from "vitest";
import { groupTerminalLogs } from "../packages/shared/src/terminal-logs.ts";
import { parseAgentTranscript, parseAgentTurns, transcriptItemGist } from "../packages/shared/src/agent-transcript.ts";
import type { AgentLogLike } from "../packages/shared/src/agent-transcript.ts";

const ESC = "\u001b";
const log = (message: string, stream: AgentLogLike["stream"] = "stdout", second = 0): AgentLogLike =>
  ({ message, stream, timestamp: `2026-10-08T03:00:${String(second).padStart(2, "0")}.000Z` });

describe("saved terminal output", () => {
  it("keeps cursor-addressed Chinese and repeated redraws as one ordered terminal stream", () => {
    const chunks = [`${ESC}[?2026h${ESC}[3;1H我${ESC}[3;3H会`, `${ESC}[3;5H检查${ESC}[?2026l`, `${ESC}[3;1H已${ESC}[3;3H完成`];
    const logs = chunks.map((message, index) => log(message, "stdout", index));
    const original = structuredClone(logs);
    const items = parseAgentTranscript(logs, { terminalOutput: true });
    expect(items).toEqual([{ kind: "terminal", chunks, stream: "stdout", timestamp: logs[2]!.timestamp }]);
    expect(transcriptItemGist(items[0]!)).toBeUndefined();
    expect(logs).toEqual(original);
    // Server report extraction does not opt into saved-screen rendering.
    expect(parseAgentTranscript(logs).some((item) => item.kind === "terminal")).toBe(false);
  });

  it.each([[`${ESC}`, "[3;", "5H中文"], [`${ESC}[14;`, "22H中文"], [`${ESC}[?202`, "6h中文"]])(
    "detects cursor sequences split at any PTY chunk boundary (%s)", (...chunks) => {
      const groups = groupTerminalLogs(chunks.map((chunk) => log(chunk)));
      expect(groups).toHaveLength(1);
      expect(groups[0]!.terminalChunks).toEqual(chunks);
    },
  );

  it("preserves system and separate pipe boundaries between saved screens", () => {
    const messages = [log(`${ESC}[1;1Hfirst`), log("Session disconnected", "system", 1), log("warning\n", "stderr", 2), log(`${ESC}[2;1Hsecond`, "stdout", 3)];
    expect(parseAgentTranscript(messages, { terminalOutput: true }).map((item) => item.kind)).toEqual(["terminal", "event", "event", "terminal"]);
    expect(groupTerminalLogs(messages).map(({ log }) => log.stream)).toEqual(["stdout", "system", "stderr", "stdout"]);
  });

  it("retains normal JSON commands and their usage alongside a later terminal session", () => {
    const messages = [
      log('{"type":"thread.started","thread_id":"thread-1"}\n'),
      log('{"type":"item.completed","item":{"type":"command_execution","command":"pnpm test","exit_code":0,"aggregated_output":"pass"}}\n'),
      log('{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":5}}\n'),
      log("Session opened", "system", 1),
      log(`${ESC}[1;1Hresume`, "stdout", 2),
    ];
    const turns = parseAgentTurns(messages, { terminalOutput: true });
    expect(turns.flatMap((turn) => turn.items).filter((item) => item.kind === "command")).toEqual([expect.objectContaining({ command: "pnpm test", output: "pass", status: "succeeded" })]);
    expect(turns.flatMap((turn) => turn.items).at(-1)?.kind).toBe("terminal");
    expect(turns.some((turn) => turn.usage?.totalTokens === 25)).toBe(true);
  });

  it("still reassembles a split assistant JSON frame around an interleaved warning", () => {
    const messages = [log('{"type":"item.completed","item":{"type":"agent_message","text":"中文'), log("warning", "stderr", 1), log('回复"}}\n', "stdout", 2)];
    expect(parseAgentTranscript(messages, { terminalOutput: true }).find((item) => item.kind === "assistant")).toEqual(expect.objectContaining({ message: "中文回复" }));
  });

  it.each(["", "\n"])("keeps a split JSON reply separate from an immediately following PTY redraw (suffix %j)", (suffix) => {
    const messages = [
      log('{"type":"item.completed","item":{"type":"agent_message","text":"中文'),
      log("warning", "stderr", 1),
      log(`回复"}}${suffix}`, "stdout", 2),
      log(`${ESC}[1;1Hresume`, "stdout", 3),
    ];
    const items = parseAgentTranscript(messages, { terminalOutput: true });
    expect(items.filter((item) => item.kind === "assistant")).toEqual([
      expect.objectContaining({ message: "中文回复" }),
    ]);
    expect(items.filter((item) => item.kind === "raw")).toEqual([]);
    expect(items.at(-1)).toEqual({ kind: "terminal", chunks: [messages[3]!.message], stream: "stdout", timestamp: messages[3]!.timestamp });
    expect(groupTerminalLogs(messages).map(({ terminalChunks }) => terminalChunks)).toEqual([
      undefined, undefined, undefined, [messages[3]!.message],
    ]);
  });

  it("retains the next pending NDJSON frame carried in a previous frame's continuation", () => {
    const messages = [
      log('{"type":"item.completed","item":{"type":"agent_message","text":"first'),
      log(' reply"}}\n{"type":"item.completed","item":{"type":"agent_message","text":"second', "stdout", 1),
      log(' reply"}}\n', "stdout", 2),
      log(`${ESC}[1;1Hresume`, "stdout", 3),
    ];
    const items = parseAgentTranscript(messages, { terminalOutput: true });
    expect(items.filter((item) => item.kind === "assistant").map((item) => item.message)).toEqual(["first reply", "second reply"]);
    expect(items.at(-1)).toEqual(expect.objectContaining({ kind: "terminal", chunks: [messages[3]!.message] }));
  });

  it("leaves coloured plain banners and JSON-escaped controls on the existing parser path", () => {
    const messages = [log(`${ESC}[31mplain banner${ESC}[0m\n`), log('{"type":"item.completed","item":{"type":"agent_message","text":"literal \\u001b[3;5H"}}\n')];
    expect(groupTerminalLogs(messages).every((group) => !group.terminalChunks)).toBe(true);
    expect(parseAgentTranscript(messages, { terminalOutput: true }).map((item) => item.kind)).toEqual(["raw", "assistant"]);
  });
});
