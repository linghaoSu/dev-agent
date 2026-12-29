import { describe, expect, it } from "vitest";

import {
  agentTokenUsageBaseline,
  CODEX_USAGE_V2_LOG,
  codexForkFrame,
  codexForkFrameForOutput,
  codexUsageBaselineLog,
  createAgentTokenUsageParserState,
  ingestAgentTokenUsageLog,
  isCodexUsageLog,
  latestTranscriptItem,
  parseAgentTokenUsage,
  parseAgentTranscript,
  parseAgentTurns,
  parseObservedModels,
  splitStdout,
  tokenUsagePhaseLog,
  transcriptItemGist,
} from "../packages/shared/src/agent-transcript.ts";
import type { AgentLog, LogStream } from "../packages/shared/src/index.ts";

/**
 * `splitStdout` is the ONE place that decides where a frame ends. The rule was
 * previously reimplemented in the transcript parser, the usage ingester and the
 * operator log view, and each copy drifted into its own frame-losing bug. These
 * cases pin the rule itself, so a future consumer inherits it rather than
 * rediscovering it.
 */
describe("stdout frame splitting", () => {
  const at = "2026-08-27T01:00:00.000Z";
  const messages = (value: string) => splitStdout(value, at).frames.map((frame) => frame.message);

  it("splits newline-delimited frames and drops blank segments", () => {
    expect(messages('{"a":1}\n\n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
    expect(splitStdout('{"a":1}\n', at).pending).toBeUndefined();
  });

  it("carries over a tail that opened JSON but has not closed it", () => {
    const split = splitStdout('{"a":1}\n{"b":', at);
    expect(split.frames.map((frame) => frame.message)).toEqual(['{"a":1}']);
    expect(split.pending?.message).toBe('{"b":');
  });

  it("treats a complete frame without a trailing newline as complete", () => {
    const split = splitStdout('{"a":1}', at);
    expect(split.frames.map((frame) => frame.message)).toEqual(['{"a":1}']);
    expect(split.pending).toBeUndefined();
  });

  /**
   * The round-5 defect: plain text can never be completed by a later chunk, so
   * buffering it only let it concatenate onto the next frame and destroy both.
   */
  it("never carries over plain text", () => {
    expect(splitStdout("progress", at).pending).toBeUndefined();
    expect(messages("progress")).toEqual(["progress"]);
    expect(splitStdout("banner\n{\"a\":", at).pending?.message).toBe('{"a":');
  });

  /**
   * The round-6 defect: `[` alone is not evidence of JSON. A runtime that
   * prefixes its plain output (`[INFO] starting`) opened with one, was held as
   * a pending array and swallowed the next frame — the same failure the
   * unprefixed case had, one round earlier. The tail is now scanned as a JSON
   * prefix, so `[INFO]` is rejected at the `I`.
   */
  it("does not treat a bracketed log prefix as an unfinished array", () => {
    for (const line of ["[INFO] starting", "[debug] ready", "npm WARN [x]", "[]extra", "[1,2]tail"]) {
      expect(splitStdout(line, at).pending).toBeUndefined();
    }
    // Genuine array prefixes still wait.
    expect(splitStdout('[1,2', at).pending?.message).toBe("[1,2");
    expect(splitStdout('[{"a"', at).pending?.message).toBe('[{"a"');
  });

  /**
   * Every prefix of a real frame must be recognised as one, or that frame is
   * lost the moment a chunk boundary lands on the wrong character.
   */
  it("accepts every prefix of a realistic frame", () => {
    const frame = JSON.stringify({
      type: "turn.completed",
      item: { id: "x", text: 'quote " and \\ backslash {[', values: [1, -1.5e-8, true, null, ""] },
    });
    for (let cut = 1; cut < frame.length; cut += 1) {
      expect({ cut, pending: splitStdout(frame.slice(0, cut), at).pending !== undefined })
        .toEqual({ cut, pending: true });
    }
    expect(splitStdout(frame, at).pending).toBeUndefined();
  });

  it("reassembles a frame split across two chunks", () => {
    const first = splitStdout('{"type":"turn.', at);
    expect(first.frames).toEqual([]);
    const second = splitStdout(`${first.pending!.message}completed"}\n`, at);
    expect(second.frames.map((frame) => frame.message)).toEqual(['{"type":"turn.completed"}']);
    expect(second.pending).toBeUndefined();
  });
});

describe("observed models", () => {
  it("collects the model ids Claude and Codex frames report, in first-seen order", () => {
    expect(parseObservedModels([
      log("stdout", JSON.stringify({ type: "system", subtype: "init", model: "claude-fable-5.1" }), 0),
      log("stdout", JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-fable-5-1", content: [] } }), 1),
      log("stdout", JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-fable-5-1", content: [] } }), 2),
      log("stdout", JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 }, model: "gpt-5.4" }), 3),
      log("stderr", "noise", 4),
    ])).toEqual(["claude-fable-5.1", "claude-fable-5-1", "gpt-5.4"]);
  });

  it("ignores subagent frames so a cheaper delegate is not reported as a model swap", () => {
    expect(parseObservedModels([
      log("stdout", JSON.stringify({ type: "system", subtype: "init", model: "claude-fable-5-1" }), 0),
      log("stdout", JSON.stringify({
        type: "assistant", parent_tool_use_id: "toolu_explore",
        message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [] },
      }), 1),
      log("stdout", JSON.stringify({
        type: "assistant", parent_tool_use_id: null,
        message: { role: "assistant", model: "claude-fable-5-1", content: [] },
      }), 2),
    ])).toEqual(["claude-fable-5-1"]);
  });

  it("reads opencode's model from its --print-logs stream line, skipping the small title model", () => {
    // Captured from opencode 1.18.30 with --print-logs --log-level INFO.
    expect(parseObservedModels([
      log("stdout", JSON.stringify({ type: "step_start", part: { type: "step-start" } }), 0),
      log("stderr", "timestamp=2026-09-09T10:51:21.946Z level=INFO run=f367d25a message=stream providerID=github-copilot modelID=gpt-4.1 session.id=ses_1 small=true agent=title mode=primary\n", 1),
      log("stderr", "timestamp=2026-09-09T10:51:24.190Z level=INFO run=f367d25a message=stream providerID=github-copilot modelID=claude-fable-5.1 session.id=ses_1 small=false agent=build mode=primary\n", 2),
      log("stderr", "timestamp=2026-09-09T10:51:24.219Z level=INFO run=f367d25a message=\"llm runtime selected\" llm.runtime=ai-sdk llm.provider=github-copilot llm.model=claude-fable-5.1\n", 3),
    ])).toEqual(["github-copilot/claude-fable-5.1"]);
    // Without --print-logs the JSON frames alone still carry nothing.
    expect(parseObservedModels([
      log("stdout", JSON.stringify({ type: "text", part: { type: "text", text: "hi" } }), 0),
    ])).toEqual([]);
  });

  it("reassembles an opencode stderr line whose modelID straddles two chunks", () => {
    const line = "timestamp=2026-09-09T10:51:24.190Z level=INFO run=f367 message=stream providerID=github-copilot modelID=gpt-6-astra session.id=ses_1 small=false agent=build\n";
    const cut = line.indexOf("-astra");
    expect(parseObservedModels([
      log("stderr", line.slice(0, cut), 0),
      log("stderr", line.slice(cut), 1),
    ])).toEqual(["github-copilot/gpt-6-astra"]);
    // `small=true` split off into the next chunk must still exclude the line.
    const small = "x level=INFO message=stream providerID=github-copilot modelID=gpt-4.1 session.id=ses_1 small=true agent=title\n";
    const cut2 = small.indexOf("small=");
    expect(parseObservedModels([
      log("stderr", small.slice(0, cut2), 0),
      log("stderr", small.slice(cut2), 1),
    ])).toEqual([]);
    // A final chunk without a trailing newline is still read.
    expect(parseObservedModels([log("stderr", line.trimEnd(), 0)])).toEqual(["github-copilot/gpt-6-astra"]);
  });

  it("reads the session.model frame the worker appends from Codex's rollout", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({ type: "session.model", source: "codex_rollout", model: "gpt-6-astra" }), 0),
    ]);
    expect(transcript).toEqual([expect.objectContaining({ kind: "event", label: "session.model", message: "实际模型 · gpt-6-astra" })]);
    expect(parseObservedModels([
      log("stdout", JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }), 0),
      log("stdout", JSON.stringify({ type: "session.model", source: "codex_rollout", model: "gpt-6-astra" }), 1),
    ])).toEqual(["gpt-6-astra"]);
  });

  it("reads a model out of a frame split across two chunks", () => {
    const frame = JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5" });
    expect(parseObservedModels([
      log("stdout", frame.slice(0, 20), 0),
      log("stdout", `${frame.slice(20)}\n`, 1),
    ])).toEqual(["claude-opus-5"]);
  });
});

describe("agent transcript parsing", () => {
  it("joins stock OpenCode text parts only within the same assistant message and session", () => {
    const text = (sessionID: string, messageID: string, content: string, index: number) => log("stdout", JSON.stringify({
      type: "text", timestamp: index, sessionID,
      part: { id: `prt_${index}`, sessionID, messageID, type: "text", text: content, time: { start: index, end: index } },
    }), index);
    const final = text("ses_current", "msg_reply", "reply", 4);
    const logs = [
      text("ses_previous", "msg_preamble", "Earlier message", 0),
      text("ses_previous", "msg_reply", "Previous session", 1),
      text("ses_current", "msg_reply", "Complete ", 2),
      log("stderr", "\u001b[2Kprovider log", 3),
      final,
    ];
    const transcript = parseAgentTranscript(logs);
    const displayed = parseAgentTranscript(logs, { terminalOutput: true });

    expect(transcript.map((item) => item.kind)).toEqual(["assistant", "assistant", "event", "assistant"]);
    expect(transcript.filter((item) => item.kind === "assistant").map((item) => item.message))
      .toEqual(["Earlier message", "Previous session", "Complete reply"]);
    expect(transcript.at(-1)).toEqual({ kind: "assistant", message: "Complete reply", timestamp: final.timestamp });
    expect(displayed).toEqual([
      transcript[0], transcript[1], expect.objectContaining({ kind: "terminal", stream: "stderr" }), transcript[3],
    ]);
  });

  it("turns mixed Codex event logs into ordered transcript items", () => {
    const logs = [
      log("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-1" }), 0),
      log("system", "Runner claimed task task-1", 1),
      log(
        "stdout",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            command: "pnpm test -- tests/reporter.test.ts",
            exit_code: 0,
            output: "PASS tests/reporter.test.ts\n2 passed",
          },
        }),
        2,
      ),
      log("stderr", "warning: auth refresh skipped", 3),
      log(
        "stdout",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "assistant_message",
            text: "Implemented transcript parser and digest.",
          },
        }),
        4,
      ),
    ];

    const transcript = parseAgentTranscript(logs);

    expect(transcript.map((item) => item.kind)).toEqual(["event", "event", "command", "event", "assistant"]);
    expect(transcript[0]).toMatchObject({ kind: "event", label: "thread.started", stream: "stdout" });
    expect(transcript[1]).toMatchObject({
      kind: "event",
      label: "system",
      message: "Runner claimed task task-1",
      stream: "system",
    });
    expect(transcript[2]).toMatchObject({
      kind: "command",
      command: "pnpm test -- tests/reporter.test.ts",
      exitCode: 0,
      output: "PASS tests/reporter.test.ts\n2 passed",
      status: "succeeded",
    });
    expect(transcript[3]).toMatchObject({
      kind: "event",
      label: "stderr",
      message: "warning: auth refresh skipped",
      stream: "stderr",
    });
    expect(transcript[4]).toMatchObject({
      kind: "assistant",
      message: "Implemented transcript parser and digest.",
    });
  });

  it("reassembles chunked Codex JSON logs and renders started commands as running", () => {
    const started = JSON.stringify({
      type: "item.started",
      item: {
        id: "item_14",
        type: "command_execution",
        command: "/bin/sh -lc \"printf '%s\\n' 'https://dl-cdn.alpinelinux.org'\"",
      },
    });
    const completed = JSON.stringify({
      type: "item.completed",
      item: {
        type: "assistant_message",
        text: "Review still running.",
      },
    });

    const transcript = parseAgentTranscript([
      log("stdout", started.slice(0, 72), 0),
      log("stdout", `${started.slice(72)}\n${completed}\n`, 1),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "command",
        command: expect.stringContaining("dl-cdn.alpinelinux.org"),
        status: "running",
      }),
      expect.objectContaining({
        kind: "assistant",
        message: "Review still running.",
      }),
    ]);
  });

  it.each(["", "\n"])("keeps split stdout JSON intact across a saved stderr screen (suffix %j)", (suffix) => {
    const logs = [
      log("stdout", '{"type":"item.completed","item":{"type":"agent_message","text":"中文', 0),
      log("stderr", "\u001b[1;1Hwarning", 1),
      log("stdout", `回复"}}${suffix}`, 2),
      log("stdout", "\u001b[1;1Hresume", 3),
    ];
    const original = structuredClone(logs);
    const displayed = parseAgentTranscript(logs, { terminalOutput: true });
    expect(displayed).toEqual([
      expect.objectContaining({ kind: "terminal", stream: "stderr", chunks: [logs[1]!.message] }),
      expect.objectContaining({ kind: "assistant", message: "中文回复", timestamp: logs[0]!.timestamp }),
      expect.objectContaining({ kind: "terminal", stream: "stdout", chunks: [logs[3]!.message] }),
    ]);
    // The display-only mode leaves report extraction and source rows intact.
    const reported = parseAgentTranscript(logs);
    expect(reported.map((item) => item.kind)).toEqual(["event", "assistant", "raw"]);
    expect(reported[1]).toEqual(expect.objectContaining({ message: "中文回复" }));
    expect(logs).toEqual(original);
  });

  it("preserves complete JSON frame order around a partial frame and a stderr screen", () => {
    const frame = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    const second = frame("second");
    const logs = [
      log("stdout", `${frame("first")}\n${second.slice(0, 40)}`, 0),
      log("stderr", "\u001b[1;1Hwarning", 1),
      log("stdout", `${second.slice(40)}\n${frame("third")}\n`, 2),
      log("stdout", "\u001b[1;1Hresume", 3),
    ];
    const displayed = parseAgentTranscript(logs, { terminalOutput: true });
    expect(displayed.map((item) => item.kind)).toEqual(["assistant", "terminal", "assistant", "assistant", "terminal"]);
    expect(displayed.filter((item) => item.kind === "assistant").map((item) => item.message)).toEqual(["first", "second", "third"]);
    expect(parseAgentTranscript(logs).filter((item) => item.kind === "assistant").map((item) => item.message)).toEqual(["first", "second", "third"]);
  });

  it("preserves unknown JSON events and malformed stdout as raw fallback rows", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({ type: "new.codex.event", payload: { value: 1 } }), 0),
      log("stdout", "{not-json", 1),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "raw",
        message: expect.stringContaining("new.codex.event"),
        reason: "unknown_event",
        stream: "stdout",
      }),
      expect.objectContaining({
        kind: "raw",
        message: "{not-json",
        reason: "malformed_json",
        stream: "stdout",
      }),
    ]);
  });

  it("extracts token usage samples and diffs reused session cumulative values", () => {
    const previous = [
      log("stdout", JSON.stringify({
        type: "turn.completed",
        thread_id: "session-1",
        usage: {
          input_tokens: 100,
          output_tokens: 40,
          cached_input_tokens: 20,
          total_tokens: 140,
        },
      }), 0),
    ];
    const current = [
      log("stdout", JSON.stringify({
        type: "turn.completed",
        thread_id: "session-1",
        usage: {
          input_tokens: 130,
          output_tokens: 55,
          cached_input_tokens: 25,
          total_tokens: 185,
        },
      }).slice(0, 60), 1),
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-1",
        usage: {
          input_tokens: 130,
          output_tokens: 55,
          cached_input_tokens: 25,
          total_tokens: 185,
        },
      }).slice(60)}\n${JSON.stringify({
        type: "thread.completed",
        thread_id: "session-2",
        token_usage: {
          inputTokens: "12",
          outputTokens: 8,
          totalTokens: 20,
        },
      })}\n`, 2),
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-3",
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          reasoning_output_tokens: 6,
        },
      })}\n`, 3),
    ];

    const usage = parseAgentTokenUsage(current, { baselineLogs: previous });

    expect(usage.samples).toEqual([
      expect.objectContaining({
        label: "turn.completed",
        inputTokens: 30,
        outputTokens: 15,
        cachedInputTokens: 5,
        totalTokens: 45,
      }),
      expect.objectContaining({
        label: "thread.completed",
        inputTokens: 12,
        outputTokens: 8,
        cachedInputTokens: 0,
        totalTokens: 20,
      }),
      expect.objectContaining({
        label: "turn.completed",
        inputTokens: 10,
        outputTokens: 4,
        cachedInputTokens: 0,
        totalTokens: 20,
      }),
    ]);
    expect(usage.total).toEqual({
      inputTokens: 52,
      outputTokens: 27,
      cachedInputTokens: 5,
      totalTokens: 85,
    });
  });

  it("diffs Codex resume usage when turn.completed omits the thread id", () => {
    const previous = [
      log("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-1" }), 0),
      log("stdout", JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 100,
          output_tokens: 40,
          total_tokens: 140,
        },
      }), 1),
    ];
    const current = [
      log("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-1" }), 2),
      log("stdout", JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 130,
          output_tokens: 55,
          total_tokens: 185,
        },
      }), 3),
    ];

    const usage = parseAgentTokenUsage(current, { baselineLogs: previous });

    expect(usage.samples).toEqual([
      expect.objectContaining({
        source: "thread-1",
        inputTokens: 30,
        outputTokens: 15,
        totalTokens: 45,
      }),
    ]);
    expect(usage.total).toEqual({
      inputTokens: 30,
      outputTokens: 15,
      cachedInputTokens: 0,
      totalTokens: 45,
    });
  });

  it("resumes token parsing from serialized state across split frames and counter resets", () => {
    const started = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({ type: "thread.started", thread_id: "thread-1" })}\n`, 0),
      createAgentTokenUsageParserState([{
        source: "thread-1",
        totals: { inputTokens: 100, outputTokens: 40, cachedInputTokens: 20, totalTokens: 140 },
      }]),
    );
    const message = JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 130, output_tokens: 55, cached_input_tokens: 25, total_tokens: 185 },
    });
    const split = ingestAgentTokenUsageLog(log("stdout", message.slice(0, 40), 1), started.state);
    const completed = ingestAgentTokenUsageLog(log("stdout", `${message.slice(40)}\n`, 2), split.state);
    const reset = ingestAgentTokenUsageLog(log("stdout", `${JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 10, output_tokens: 4, cached_input_tokens: 0, total_tokens: 14 },
    })}\n`, 3), completed.state);

    expect(completed.increments).toEqual([
      expect.objectContaining({
        source: "thread-1",
        frameIndex: 0,
        inputTokens: 30,
        outputTokens: 15,
        cachedInputTokens: 5,
        totalTokens: 45,
      }),
    ]);
    expect(reset.increments).toEqual([
      expect.objectContaining({
        source: "thread-1",
        inputTokens: 10,
        outputTokens: 4,
        cachedInputTokens: 0,
        totalTokens: 14,
      }),
    ]);
  });

  it("scopes model context per source so new sessions do not inherit the previous model", () => {
    const first = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-a",
        model: "gpt-5-codex",
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      })}\n`, 0),
      createAgentTokenUsageParserState(),
    );
    expect(first.increments).toEqual([
      expect.objectContaining({ source: "session-a", model: "gpt-5-codex" }),
    ]);

    // session-b never announces a model — its usage must stay unattributed.
    const second = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-b",
        usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
      })}\n`, 1),
      first.state,
    );
    expect(second.increments).toEqual([
      expect.objectContaining({ source: "session-b", model: undefined }),
    ]);

    // Returning to session-a (e.g. resume) restores its remembered model.
    const third = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-a",
        usage: { input_tokens: 130, output_tokens: 15, total_tokens: 145 },
      })}\n`, 2),
      second.state,
    );
    expect(third.increments).toEqual([
      expect.objectContaining({ source: "session-a", model: "gpt-5-codex" }),
    ]);
  });

  it("keeps per-session models intact when an explicit-source frame interleaves", () => {
    const first = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-a",
        model: "gpt-5-codex",
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      })}\n`, 0),
      createAgentTokenUsageParserState(),
    );

    // Interleaved frame with its OWN thread_id and model, no thread.started:
    // must bind gpt-4o to session-b, not overwrite session-a's model.
    const second = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-b",
        model: "gpt-4o",
        usage: { input_tokens: 20, output_tokens: 2, total_tokens: 22 },
      })}\n`, 1),
      first.state,
    );
    expect(second.increments).toEqual([
      expect.objectContaining({ source: "session-b", model: "gpt-4o" }),
    ]);

    const third = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-a",
        usage: { input_tokens: 130, output_tokens: 15, total_tokens: 145 },
      })}\n`, 2),
      second.state,
    );
    expect(third.increments).toEqual([
      expect.objectContaining({ source: "session-a", model: "gpt-5-codex" }),
    ]);
  });

  it("carries model attribution through serialized state without fresh model frames", () => {
    const first = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "thread-1",
        model: "gpt-5-codex",
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      })}\n`, 0),
      createAgentTokenUsageParserState(),
    );

    // Simulate cross-task context reuse: only the serialized per-source state
    // survives (as seeded at task creation), then usage continues silently.
    const seeded = createAgentTokenUsageParserState(
      first.state.previousBySource,
      first.state.modelBySource,
    );
    const resumed = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "thread-1",
        usage: { input_tokens: 150, output_tokens: 20, total_tokens: 170 },
      })}\n`, 1),
      seeded,
    );
    expect(resumed.increments).toEqual([
      expect.objectContaining({
        source: "thread-1",
        model: "gpt-5-codex",
        inputTokens: 50,
        outputTokens: 10,
        totalTokens: 60,
      }),
    ]);
  });

  it("respects an explicit total_tokens of 0 instead of recomputing the sum", () => {
    const result = ingestAgentTokenUsageLog(
      log("stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "thread-zero",
        usage: { input_tokens: 12, output_tokens: 7, total_tokens: 0 },
      })}\n`, 0),
      createAgentTokenUsageParserState(),
    );
    expect(result.increments).toEqual([
      expect.objectContaining({
        inputTokens: 12,
        outputTokens: 7,
        totalTokens: 0,
      }),
    ]);
  });

  it("renders Codex tool and function calls as tool transcript items", () => {
    const transcript = parseAgentTranscript([
      log(
        "stdout",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "tool_call",
            name: "web_search",
            output: "found task evidence",
            status: "succeeded",
          },
        }),
        0,
      ),
      log(
        "stdout",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "function_call",
            tool: "run_tests",
            exitCode: 1,
            output: "1 failed",
          },
        }),
        1,
      ),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "tool",
        tool: "web_search",
        title: "web_search",
        output: "found task evidence",
        status: "succeeded",
      }),
      expect.objectContaining({
        kind: "tool",
        tool: "run_tests",
        output: "1 failed",
        status: "failed",
      }),
    ]);
  });

  it("parses Codex MCP and subagent thread items for richer task rendering", () => {
    const transcript = parseAgentTranscript([
      log(
        "stdout",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "mcp_tool_call",
            server: "gitlab",
            tool: "get_merge_request",
            arguments: { iid: 822 },
            result: {
              content: [{ type: "text", text: "MR title" }],
            },
            status: "completed",
            duration_ms: 42,
          },
        }),
        0,
      ),
      log(
        "stdout",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "collab_tool_call",
            tool: "spawn_agent",
            receiver_thread_ids: ["thread-child"],
            prompt: "Inspect terminal rendering",
            status: "completed",
            agents_states: {
              "thread-child": {
                status: "running",
                message: "Collecting references",
              },
            },
          },
        }),
        1,
      ),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "tool",
        title: "gitlab/get_merge_request",
        input: expect.stringContaining("\"iid\": 822"),
        output: "MR title",
        status: "succeeded",
        durationMs: 42,
      }),
      expect.objectContaining({
        kind: "subagent",
        action: "spawn_agent",
        agentThreads: ["thread-child"],
        prompt: "Inspect terminal rendering",
        status: "succeeded",
        agents: [
          expect.objectContaining({
            threadId: "thread-child",
            status: "running",
            message: "Collecting references",
          }),
        ],
      }),
    ]);
  });

  it("parses browser_action operationId entries", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: {
          type: "browser_action",
          operationId: "op_123_abcd",
          action: "click login",
          url: "http://app.test/login",
          videoTimeMs: 2500,
          screenshotPath: "screenshots/op_123_abcd.png",
          status: "completed",
        },
      }), 0),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "browser_action",
        operationId: "op_123_abcd",
        action: "click login",
        videoTimeMs: 2500,
        status: "succeeded",
      }),
    ]);
  });

  /**
   * a previous review review: Claude stream-json emits the final reply twice — an
   * `assistant` frame and the terminal `result` frame. Only one assistant
   * item may reach the web transcript.
   */
  it("does not duplicate the final reply across Claude assistant and result frames", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "已修复并推送。" }] },
      }), 0),
      log("stdout", JSON.stringify({ type: "result", result: "已修复并推送。" }), 1),
    ]);

    expect(transcript.filter((item) => item.kind === "assistant")).toEqual([
      expect.objectContaining({ kind: "assistant", message: "已修复并推送。" }),
    ]);
  });

  it("keeps a result-only final reply when no paired assistant frame exists", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({ type: "result", result: "已修复并推送。" }), 0),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({ kind: "assistant", message: "已修复并推送。" }),
    ]);
  });


  /**
   * Observed on a live Copilot-routed review (task aab2d7e3): every Claude
   * frame whose content was a `thinking`, `tool_use` or `tool_result` block
   * rendered as a raw JSON blob, because only `text` parts were read.
   */
  it("renders Claude stream-json tool and thinking blocks instead of raw JSON", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "system",
        subtype: "init",
        model: "claude-fable-5-1",
        session_id: "s1",
        apiKeySource: "none",
      }), 0),
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "先看 diff 范围。", signature: "sig" }] },
      }), 1),
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git diff --stat" } }] },
      }), 2),
      log("stdout", JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: " 2 files changed", is_error: false }] },
      }), 3),
      // Behind a custom base URL Claude ships thinking blocks with only the signature.
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig2" }] },
      }), 4),
    ]);

    expect(transcript.filter((item) => item.kind === "raw")).toEqual([]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "event", label: "session.init", message: "Agent 会话已启动 · claude-fable-5-1" }),
      expect.objectContaining({ kind: "reasoning", text: "先看 diff 范围。" }),
      // tool_use + tool_result share the id and collapse into ONE row that
      // keeps the call's name and input and gains the result.
      expect.objectContaining({
        kind: "tool",
        id: "toolu_1",
        tool: "Bash",
        title: "Bash",
        command: "git diff --stat",
        output: " 2 files changed",
        status: "succeeded",
      }),
      expect.objectContaining({ kind: "reasoning", text: "（推理内容已隐藏）" }),
    ]);
  });


  /**
   * Same defect for opencode (task bff787fb): `run --format json` wraps every
   * frame in `part`, and only `text` parts were read — tool calls, reasoning
   * and the step bookends all rendered as raw JSON.
   */
  it("renders opencode --format json tool and reasoning parts instead of raw JSON", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({ type: "step_start", part: { type: "step-start", snapshot: "abc" } }), 0),
      log("stdout", JSON.stringify({ type: "reasoning", part: { type: "reasoning", text: "先看 diff。" } }), 1),
      log("stdout", JSON.stringify({
        type: "tool_use",
        part: {
          type: "tool", tool: "bash", callID: "call_1",
          state: { status: "running", input: { command: "git diff --stat" }, title: "git diff --stat" },
        },
      }), 2),
      log("stdout", JSON.stringify({
        type: "tool_use",
        part: {
          type: "tool", tool: "bash", callID: "call_1",
          state: { status: "completed", input: { command: "git diff --stat" }, output: " 3 files changed", title: "git diff --stat", time: { start: 1000, end: 1272 } },
        },
      }), 3),
      log("stdout", JSON.stringify({ type: "text", part: { type: "text", text: "变更范围确认。" } }), 4),
      log("stdout", JSON.stringify({ type: "step_finish", part: { type: "step-finish", reason: "tool-calls", tokens: { total: 1 } } }), 5),
    ]);

    expect(transcript.filter((item) => item.kind === "raw")).toEqual([]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "event", label: "step.start" }),
      expect.objectContaining({ kind: "reasoning", text: "先看 diff。" }),
      expect.objectContaining({
        kind: "tool",
        id: "call_1",
        tool: "bash",
        // opencode's own title is the whole command; once it is lifted into
        // `command` the header keeps the tool name instead of repeating it.
        title: "bash",
        command: "git diff --stat",
        output: " 3 files changed",
        status: "succeeded",
        durationMs: 272,
      }),
      expect.objectContaining({ kind: "assistant", message: "变更范围确认。" }),
      expect.objectContaining({ kind: "event", label: "step.finish", message: "step.finish · tool-calls" }),
    ]);
  });

  it("keeps the tool call when a Claude frame mixes a text preamble with tool_use", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [
          { type: "text", text: "让我先跑一下测试。" },
          { type: "tool_use", id: "toolu_3", name: "Bash", input: { command: "pnpm test" } },
        ] },
      }), 0),
      log("stdout", JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_3", content: "ok", is_error: false }] },
      }), 1),
    ]);
    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "tool", tool: "Bash", title: "Bash", output: "ok", status: "succeeded",
        command: "pnpm test",
        input: "让我先跑一下测试。",
      }),
    ]);
  });

  it("does not let a leading thinking block swallow the text or tool_use after it", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [
          { type: "thinking", thinking: "考虑一下", signature: "s" },
          { type: "text", text: "最终结论：通过。" },
        ] },
      }), 0),
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [
          { type: "thinking", thinking: "再看看", signature: "s" },
          { type: "tool_use", id: "toolu_4", name: "Read", input: { file_path: "/a" } },
        ] },
      }), 1),
      log("stdout", JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_4", content: "body" }] },
      }), 2),
    ]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "assistant", message: "最终结论：通过。" }),
      expect.objectContaining({ kind: "tool", tool: "Read", title: "Read", output: "body", status: "succeeded" }),
    ]);
  });

  it("marks a Claude tool_result with is_error as a failed tool row", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "/x" } }] },
      }), 0),
      log("stdout", JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "ENOENT" }], is_error: true }] },
      }), 1),
    ]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "tool", tool: "Read", output: "ENOENT", status: "failed" }),
    ]);
  });

  it("keeps a terminal result frame whose text differs from the assistant frame", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "正在修复。" }] },
      }), 0),
      log("stdout", JSON.stringify({ type: "result", result: "已修复并推送。" }), 1),
    ]);

    expect(transcript.filter((item) => item.kind === "assistant")).toEqual([
      expect.objectContaining({ message: "正在修复。" }),
      expect.objectContaining({ message: "已修复并推送。" }),
    ]);
  });

  /**
   * a previous review review (round 2): dedup compares the terminal frame against the
   * LATEST assistant text only. A terminal frame repeating an EARLY text
   * after a different declaration in between is the stream's final word and
   * must keep its chronological position.
   */
  it("keeps a terminal frame repeating an earlier text after an intervening reply", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "{\"result\":\"fixed\"}" }] },
      }), 0),
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "{\"result\":\"refused\"}" }] },
      }), 1),
      log("stdout", JSON.stringify({ type: "result", result: "{\"result\":\"fixed\"}" }), 2),
    ]);

    expect(transcript.filter((item) => item.kind === "assistant").map((item) => item.message)).toEqual([
      "{\"result\":\"fixed\"}",
      "{\"result\":\"refused\"}",
      "{\"result\":\"fixed\"}",
    ]);
  });

  /**
   * a previous review review (round 3): a stderr warning between the assistant frame and
   * the terminal frame is its own transcript item. Treating it as a separator
   * broke the pair and duplicated the final reply again.
   */
  it("drops the terminal duplicate across an intervening stderr warning", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "已修复并推送。" }] },
      }), 0),
      log("stderr", "warning: deprecated flag --foo", 1),
      log("stdout", JSON.stringify({ type: "result", result: "已修复并推送。" }), 2),
    ]);

    expect(transcript.filter((item) => item.kind === "assistant")).toEqual([
      expect.objectContaining({ kind: "assistant", message: "已修复并推送。" }),
    ]);
  });
});

/**
 * Codex App Server announces a thread item twice under one `item.id` —
 * `item.started` then `item.completed`. Rendering both duplicated every
 * command in the web transcript (a real 24-item task produced 43 rows).
 */
describe("thread item lifecycle reduction", () => {
  it("collapses item.started and item.completed for one id into a single item", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.started",
        item: { id: "item_1", type: "command_execution", command: "pnpm test", aggregated_output: "", exit_code: null, status: "in_progress" },
      }), 0),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "pnpm test", aggregated_output: "2 passed", exit_code: 0, status: "completed" },
      }), 1),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "command",
        id: "item_1",
        lifecycle: "completed",
        command: "pnpm test",
        output: "2 passed",
        exitCode: 0,
        status: "succeeded",
        // The item keeps its own clock: it began when the start frame landed.
        startedAt: at(0),
        timestamp: at(1),
      }),
    ]);
  });

  it("keeps the item at the position of its first frame", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.started",
        item: { id: "item_1", type: "command_execution", command: "first", status: "in_progress" },
      }), 0),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_2", type: "assistant_message", text: "中途结论" },
      }), 1),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "first", exit_code: 0, output: "done" },
      }), 2),
    ]);

    // Chronological order is what reporter.ts's structuredResultSource scans:
    // the reduced command must not jump ahead of the assistant message.
    expect(transcript.map((item) => item.kind)).toEqual(["command", "assistant"]);
    expect(transcript[0]).toMatchObject({ output: "done", status: "succeeded" });
  });

  it("keeps distinct ids as distinct items", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "one", exit_code: 0, output: "a" },
      }), 0),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_2", type: "command_execution", command: "two", exit_code: 0, output: "b" },
      }), 1),
    ]);

    expect(transcript.map((item) => (item.kind === "command" ? item.command : item.kind))).toEqual(["one", "two"]);
  });

  it("never lets a start frame's empty output erase a captured result", () => {
    // Out-of-order or redelivered frames must not lose work already reported.
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "run", exit_code: 0, output: "result kept" },
      }), 0),
      log("stdout", JSON.stringify({
        type: "item.started",
        item: { id: "item_1", type: "command_execution", command: "run", aggregated_output: "", status: "in_progress" },
      }), 1),
    ]);

    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({ output: "result kept", status: "succeeded" });
  });

  it("leaves id-less frames from other runners untouched", () => {
    // Claude stream-json and opencode carry no item ids and no lifecycle;
    // two identical frames are two genuine events, not a duplicate pair.
    const frame = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "步骤说明" }] },
    });
    const transcript = parseAgentTranscript([log("stdout", frame, 0), log("stdout", frame, 1)]);

    expect(transcript).toHaveLength(2);
    expect(transcript.every((item) => item.id === undefined)).toBe(true);
  });

  it("still emits an item that only ever started", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.started",
        item: { id: "item_9", type: "command_execution", command: "long running", status: "in_progress" },
      }), 0),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({ kind: "command", id: "item_9", lifecycle: "started", status: "running" }),
    ]);
  });

  it("gives reasoning its own kind instead of a generic event row", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "reasoning", text: "先读技能约束" },
      }), 0),
    ]);

    expect(transcript).toEqual([
      expect.objectContaining({ kind: "reasoning", text: "先读技能约束" }),
    ]);
  });

  it("exposes file_change payloads as structured changes alongside the text output", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_1",
          type: "file_change",
          changes: [{ kind: "add", path: "src/new.ts" }, { kind: "delete", path: "src/old.ts" }],
        },
      }), 0),
    ]);

    expect(transcript[0]).toMatchObject({
      kind: "tool",
      tool: "file_change",
      changes: [{ kind: "add", path: "src/new.ts" }, { kind: "delete", path: "src/old.ts" }],
      // The flat text stays for the GitLab report path, which has no UI.
      output: "add: src/new.ts\ndelete: src/old.ts",
    });
  });
});

describe("turn grouping", () => {
  it("splits items on turn boundaries and consumes the boundary events", () => {
    const turns = parseAgentTurns([
      log("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-a" }), 0),
      log("stdout", JSON.stringify({ type: "turn.started" }), 1),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "one", exit_code: 0, output: "a" },
      }), 2),
      log("stdout", JSON.stringify({ type: "turn.completed" }), 3),
      log("stdout", JSON.stringify({ type: "turn.started" }), 4),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_2", type: "command_execution", command: "two", exit_code: 1, output: "b" },
      }), 5),
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      id: "thread-a#0",
      index: 0,
      threadId: "thread-a",
      status: "completed",
      completedAt: at(3),
    });
    // Boundary frames are structure, not content — they must not render as rows.
    expect(turns[0].items.map((item) => item.kind)).toEqual(["command"]);
    // Unclosed turn holding a failure reports the failure rather than hiding it.
    expect(turns[1]).toMatchObject({ index: 1, status: "failed" });
    expect(turns[1].completedAt).toBeUndefined();
    expect(turns[1].items[0]).toMatchObject({ turnId: "thread-a#1" });
  });

  it("puts everything in one implicit turn when the runner emits no turns", () => {
    const turns = parseAgentTurns([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "结论" }] },
      }), 0),
      log("stderr", "warning: deprecated flag", 1),
    ]);

    expect(turns).toHaveLength(1);
    expect(turns[0].items.map((item) => item.kind)).toEqual(["assistant", "event"]);
  });

  it("drops turns that hold no renderable items", () => {
    const turns = parseAgentTurns([
      log("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-a" }), 0),
      log("stdout", JSON.stringify({ type: "turn.started" }), 1),
      log("stdout", JSON.stringify({ type: "turn.completed" }), 2),
    ]);

    expect(turns).toEqual([]);
  });

  /**
   * Live regression (task b8f39ca7): items arriving before the first
   * `turn.started` open an implicit turn. Leaving it open once a real turn
   * began reported it as forever "进行中" in the UI.
   */
  it("closes an implicit turn when a real turn starts", () => {
    const turns = parseAgentTurns([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "assistant_message", text: "开场说明" },
      }), 0),
      log("stdout", JSON.stringify({ type: "turn.started" }), 1),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "one", exit_code: 0, output: "a" },
      }), 2),
      log("stdout", JSON.stringify({ type: "turn.completed" }), 3),
    ]);

    expect(turns.map((turn) => turn.status)).toEqual(["completed", "completed"]);
    expect(turns[0].completedAt).toBe(at(1));
  });

  /**
   * Live regression (task b8f39ca7): every turn displayed the whole task's
   * token total, because a sample landing on a shared boundary timestamp
   * matched more than one turn's range.
   */
  it("attributes each usage sample to exactly one turn", () => {
    const usageFrame = (id: string, tokens: number, index: number) =>
      log("stdout", JSON.stringify({
        type: "turn.completed",
        thread_id: id,
        usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens },
      }), index);

    const turns = parseAgentTurns([
      log("stdout", JSON.stringify({ type: "turn.started" }), 0),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "one", exit_code: 0, output: "a" },
      }), 1),
      usageFrame("session-a", 100, 2),
      log("stdout", JSON.stringify({ type: "turn.started" }), 3),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_2", type: "command_execution", command: "two", exit_code: 0, output: "b" },
      }), 4),
      usageFrame("session-a", 250, 5),
    ]);

    expect(turns).toHaveLength(2);
    // Deltas per source: 100 then 150 — never 100 and 250 in both buckets.
    expect(turns[0].usage?.totalTokens).toBe(100);
    expect(turns[1].usage?.totalTokens).toBe(150);
  });
  /**
   * A runner may re-report an unchanged cumulative total. The parser drops
   * that zero-delta sample, so any separately-built list of usage-bearing
   * frame positions counts a frame the samples do not — and every later
   * sample is then attributed one turn early.
   */
  /**
   * stdout and stderr are independent pipes. A stderr warning landing between
   * two halves of a split usage frame says nothing about that frame, but the
   * ingester used to consume the buffered half on any non-stdout row — which
   * parsed nothing AND dropped the buffer, so the second half never
   * reassembled and the tokens vanished from every consumer at once.
   * `parseAgentTranscript` learned this in the a previous review review.
   */
  it("counts Claude cache reads and writes, which sit beside input_tokens rather than inside it", () => {
    // Task 7a9b71d2 (a 6-minute, $6 review) rendered as "input 60 / total
    // 16.1k" because only the uncached remainder was read as input and the
    // 3.6M cache-read tokens never reached the total.
    const usage = parseAgentTokenUsage([
      log("stdout", JSON.stringify({
        type: "result",
        session_id: "s1",
        usage: {
          input_tokens: 60,
          cache_creation_input_tokens: 139_432,
          cache_read_input_tokens: 3_596_151,
          output_tokens: 16_029,
        },
      }), 0),
    ]);

    expect(usage.total).toEqual({
      inputTokens: 139_492,
      outputTokens: 16_029,
      cachedInputTokens: 3_596_151,
      totalTokens: 3_751_672,
    });
  });

  it("reads opencode step-finish token frames as per-step usage", () => {
    // opencode `--format json` never emits a `usage` object; each
    // `step_finish` carries `part.tokens` for that step alone (not a running
    // total), so a session with these frames used to show no usage at all.
    const frame = (id: string, tokens: Record<string, unknown>, index: number) => log("stdout", JSON.stringify({
      type: "step_finish",
      sessionID: "ses_1",
      part: { id, type: "step-finish", reason: "tool-calls", tokens },
    }), index);
    const usage = parseAgentTokenUsage([
      frame("p1", { total: 86_857, input: 4, output: 123, reasoning: 24, cache: { write: 86_706, read: 0 } }, 0),
      frame("p2", { total: 87_132, input: 2, output: 64, reasoning: 0, cache: { write: 360, read: 86_706 } }, 1),
    ]);

    expect(usage.samples.map((sample) => sample.totalTokens)).toEqual([86_857, 87_132]);
    expect(usage.total).toEqual({
      inputTokens: 87_072,
      outputTokens: 187,
      cachedInputTokens: 86_706,
      totalTokens: 173_989,
    });
  });

  it("keeps a split usage frame across an interleaved stderr row", () => {
    const frame = JSON.stringify({
      type: "turn.completed",
      thread_id: "session-a",
      usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
    });
    const half = Math.floor(frame.length / 2);

    const usage = parseAgentTokenUsage([
      log("stdout", frame.slice(0, half), 0),
      log("stderr", "warning: rate limited\n", 1),
      log("stdout", `${frame.slice(half)}\n`, 2),
    ]);

    expect(usage.samples).toHaveLength(1);
    expect(usage.total.totalTokens).toBe(50);
  });

  /**
   * The mid-stream flush above is gone, so the ONLY remaining flush is at end
   * of stream — a tail that never got its terminating newline must still be
   * parsed rather than silently dropped.
   */
  /**
   * Only text that has opened a JSON value can be completed by a later chunk.
   * Buffering plain newline-less output (a progress line, a startup banner)
   * concatenated it onto the NEXT frame — `progress{"type":"turn.completed"…}`
   * parses as nothing — so that frame's tokens were lost everywhere at once.
   */
  it("does not let newline-less plain stdout swallow the next usage frame", () => {
    const frame = JSON.stringify({
      type: "turn.completed",
      thread_id: "session-a",
      usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
    });

    const usage = parseAgentTokenUsage([
      log("stdout", "progress", 0),
      log("stderr", "warning: rate limited\n", 1),
      log("stdout", `${frame}\n`, 2),
    ]);

    expect(usage.samples).toHaveLength(1);
    expect(usage.total.totalTokens).toBe(50);
  });

  it("flushes a half-frame left buffered at end of stream", () => {
    const frame = JSON.stringify({
      type: "turn.completed",
      thread_id: "session-a",
      usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
    });
    const half = Math.floor(frame.length / 2);

    // No trailing newline: only the end-of-stream flush can complete this.
    const usage = parseAgentTokenUsage([
      log("stdout", frame.slice(0, half), 0),
      log("stdout", frame.slice(half), 1),
    ]);

    expect(usage.samples).toHaveLength(1);
    expect(usage.total.totalTokens).toBe(50);
  });

  it("attributes usage correctly when a cumulative total repeats unchanged", () => {
    const usageFrame = (id: string, tokens: number, index: number) =>
      log("stdout", JSON.stringify({
        type: "turn.completed",
        thread_id: id,
        usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens },
      }), index);

    const turns = parseAgentTurns([
      log("stdout", JSON.stringify({ type: "turn.started" }), 0),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", command: "one", exit_code: 0, output: "a" },
      }), 1),
      usageFrame("session-a", 100, 2),
      // The same cumulative total again: a zero delta, so no sample.
      usageFrame("session-a", 100, 3),
      log("stdout", JSON.stringify({ type: "turn.started" }), 4),
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: { id: "item_2", type: "command_execution", command: "two", exit_code: 0, output: "b" },
      }), 5),
      usageFrame("session-a", 150, 6),
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].usage?.totalTokens).toBe(100);
    expect(turns[1].usage?.totalTokens).toBe(50);
  });

  it("keeps the calling thread id on a subagent item", () => {
    // A bare `wait` carries no delegates at all; its sender is the only
    // information in the frame, so dropping it left an empty row.
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_27",
          type: "collab_tool_call",
          tool: "wait",
          sender_thread_id: "thread-parent",
          receiver_thread_ids: [],
          agents_states: {},
          status: "completed",
        },
      }), 0),
    ]);

    expect(transcript[0]).toMatchObject({
      kind: "subagent",
      action: "wait",
      senderThreadId: "thread-parent",
      status: "succeeded",
    });
  });
});

/**
 * The task summary shows one line of "latest progress". Getting that line from
 * the array's last element and rendering only its kind label produced two
 * separate wrongnesses, both fixed here.
 */
describe("latest transcript progress", () => {
  it("picks the newest item by time, not the last one in the array", () => {
    // Lifecycle merging folds `item.completed` back to where the command
    // started, so the completed command sits BEFORE the stderr line it
    // overtook. `.at(-1)` therefore reports a warning that has since resolved.
    const items = parseAgentTranscript([
      {
        stream: "stdout",
        timestamp: "2026-08-27T00:00:00.000Z",
        message: `${JSON.stringify({
          type: "item.started",
          item: { id: "c1", type: "command_execution", command: "pnpm test", status: "in_progress" },
        })}\n`,
      },
      { stream: "stderr", timestamp: "2026-08-27T00:00:05.000Z", message: "warning: transient hiccup\n" },
      {
        stream: "stdout",
        timestamp: "2026-08-27T00:00:09.000Z",
        message: `${JSON.stringify({
          type: "item.completed",
          item: {
            id: "c1",
            type: "command_execution",
            command: "pnpm test",
            exit_code: 0,
            status: "completed",
            aggregated_output: "ok",
          },
        })}\n`,
      },
    ]);

    expect(items.at(-1)?.kind).toBe("event");
    const latest = latestTranscriptItem(items);
    expect(latest?.kind).toBe("command");
    expect(latest?.timestamp).toBe("2026-08-27T00:00:09.000Z");
  });

  it("returns the later element when timestamps tie", () => {
    // Frames from one stdout row all carry that row's single timestamp, so a
    // tie means emission order, and the last one is the newest.
    const items = parseAgentTranscript([
      { stream: "stderr", timestamp: "2026-08-27T00:00:00.000Z", message: "first\nsecond\n" },
    ]);

    expect(latestTranscriptItem(items)).toBe(items.at(-1));
  });

  it("has nothing to report for an empty transcript", () => {
    expect(latestTranscriptItem([])).toBeUndefined();
  });

  it("shows the agent's own words for prose items, not the generic kind label", () => {
    // The whole point: "Agent 输出" told the operator nothing and sent them to
    // the transcript tab to find the actual conclusion.
    expect(transcriptItemGist({
      kind: "assistant",
      message: "修复完成，测试全部通过。",
      timestamp: "2026-08-27T00:00:00.000Z",
    })).toBe("修复完成，测试全部通过。");

    expect(transcriptItemGist({
      kind: "reasoning",
      text: "\n\n  正在检查 CSS 定位链路\n更多细节",
      timestamp: "2026-08-27T00:00:00.000Z",
    })).toBe("正在检查 CSS 定位链路");
  });

  it("leaves structural items to their semantic title", () => {
    // A command's meaning IS its structure; there is no prose to show.
    expect(transcriptItemGist({
      kind: "command",
      command: "pnpm test",
      output: "ok",
      status: "succeeded",
      timestamp: "2026-08-27T00:00:00.000Z",
    })).toBeUndefined();
  });
});

function at(index: number): string {
  return new Date(Date.UTC(2026, 4, 27, 0, 0, index)).toISOString();
}

describe("controlled output in the run timeline", () => {
  const event = (value: object, index: number) => log("stdout", JSON.stringify(value) + "\n", index);
  const delta = (kind: "assistant" | "command", id: string, text: string, index: number) =>
    event({ type: "controlled.output.delta", kind, item_id: id, text }, index);
  const live = [
    event({ type: "turn.started" }, 0),
    event({ type: "item.started", item: { type: "agent_message", id: "assistant", text: "" } }, 1),
    event({ type: "item.started", item: { type: "command_execution", id: "cmd", command: "echo test", status: "inProgress" } }, 2),
    delta("assistant", "assistant", "Live", 3),
    delta("command", "cmd", "one ", 4),
    delta("assistant", "assistant", " answer", 5),
    delta("command", "cmd", "two", 6),
  ];

  it("merges interleaved chunks into the same live items and keeps partial text out of reports", () => {
    const [turn] = parseAgentTurns(live, { liveOutput: true });
    expect(turn).toMatchObject({ status: "running", items: [
      { kind: "command", id: "cmd", command: "echo test", output: "one two", status: "running" },
      { kind: "assistant", id: "assistant", message: "Live answer" },
    ] });
    expect(parseAgentTranscript(live).map(item => item.kind)).toEqual(["event", "command"]);
  });

  it("uses final items on replay, retains real failures and scopes item IDs to each turn", () => {
    const logs = [...live,
      event({ type: "item.completed", item: { type: "command_execution", id: "cmd", command: "echo test", status: "completed", aggregated_output: "verified output", exit_code: 0 } }, 7),
      event({ type: "item.completed", item: { type: "agent_message", id: "assistant", text: "Verified answer" } }, 8),
      delta("assistant", "assistant", "late", 9),
      event({ type: "turn.completed" }, 10),
      event({ type: "turn.started" }, 11),
      event({ type: "item.completed", item: { type: "command_execution", id: "cmd", command: "false", status: "failed", exit_code: 1 } }, 12),
      event({ type: "turn.completed" }, 13),
    ];
    const turns = parseAgentTurns(logs, { liveOutput: true });
    expect(turns).toMatchObject([
      { status: "completed", items: [
        { kind: "command", output: "verified output", status: "succeeded" },
        { kind: "assistant", message: "Verified answer" },
      ] },
      { status: "failed", items: [{ kind: "command", command: "false", exitCode: 1, status: "failed" }] },
    ]);
    expect(parseAgentTranscript(logs).filter(item => item.kind === "assistant"))
      .toMatchObject([{ message: "Verified answer" }]);
  });
});

function log(stream: LogStream, message: string, index: number): AgentLog {
  return {
    id: `log-${index}`,
    message,
    stream,
    taskId: "task-1",
    timestamp: at(index),
  };
}

/**
 * Runner bookkeeping that used to render as raw JSON blobs (24 rows across a
 * 10-task sample) or as one row per banner line (88 rows for one `claude
 * doctor` probe). Both classes are now either dropped or folded.
 */
describe("runner noise handling", () => {
  it("maps Claude background-task frames to one compact notice each", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "system", subtype: "task_started", task_id: "t1",
        tool_use_id: "toolu_1", description: "Run the MR's tests", is_backgrounded: true,
      }), 0),
      log("stdout", JSON.stringify({
        type: "system", subtype: "task_notification", task_id: "t1",
        status: "completed", summary: "exit code 0", output_file: "/tmp/o",
      }), 1),
      log("stdout", JSON.stringify({ type: "system", subtype: "task_updated", task_id: "t1", patch: { status: "completed" } }), 2),
    ]);

    expect(transcript.filter((item) => item.kind === "raw")).toEqual([]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "notice", label: "后台任务", message: "已启动 · Run the MR's tests" }),
      expect.objectContaining({ kind: "notice", label: "后台任务", message: "completed · exit code 0" }),
      expect.objectContaining({ kind: "notice", label: "后台任务", message: "已更新 · completed" }),
    ]);
  });

  it("drops heartbeats, empty background-task lists and a text-free success result", () => {
    const transcript = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "tool_progress", tool_use_id: "toolu_1-heartbeat-0", tool_name: "Bash",
        parent_tool_use_id: "toolu_1", elapsed_time_seconds: 30, heartbeat: true,
      }), 0),
      log("stdout", JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [] }), 1),
      log("stdout", JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 12 }), 2),
    ]);
    expect(transcript).toEqual([]);
  });

  it("keeps a non-empty background_tasks_changed frame as a notice", () => {
    expect(parseAgentTranscript([
      log("stdout", JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ id: "t1" }] }), 0),
    ])).toEqual([
      expect.objectContaining({ kind: "notice", message: "进行中 · 1" }),
    ]);
  });

  it("renders an opencode run error as an error event", () => {
    expect(parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "error", sessionID: "ses_1",
        error: { name: "UnknownError", data: { message: "Unexpected server error.", ref: "r1" } },
      }), 0),
    ])).toEqual([
      expect.objectContaining({ kind: "event", label: "error", message: "Unexpected server error.", stream: "stderr" }),
    ]);
  });

  it("merges a probe banner arriving one log row per line into one raw item", () => {
    const transcript = parseAgentTranscript([
      log("stdout", "Claude Code doctor", 0),
      log("stdout", "Running: npm-global (2.1.266)", 1),
      log("stdout", "No installation issues found.", 2),
      log("stdout", JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "开始。" }] } }), 3),
    ]);
    expect(transcript).toEqual([
      expect.objectContaining({
        kind: "raw",
        reason: "plain_text",
        message: "Claude Code doctor\nRunning: npm-global (2.1.266)\nNo installation issues found.",
        timestamp: at(0),
      }),
      expect.objectContaining({ kind: "assistant", message: "开始。" }),
    ]);
  });

  it("stops merging plain text once the block grows large, so the tail stays a separate row", () => {
    const line = "x".repeat(500);
    const transcript = parseAgentTranscript(
      Array.from({ length: 20 }, (_, index) => log("stdout", `${line}${index}`, index)),
    );
    const raws = transcript.filter((item) => item.kind === "raw");
    expect(raws.length).toBeGreaterThan(1);
    for (const raw of raws) {
      expect(raw.message.length).toBeLessThanOrEqual(4_000);
    }
    expect(raws[raws.length - 1]?.message.endsWith("19")).toBe(true);
  });

  it("collapses consecutive content-free thinking blocks into one counted row", () => {
    const hidden = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }] },
    });
    const transcript = parseAgentTranscript([log("stdout", hidden, 0), log("stdout", hidden, 1), log("stdout", hidden, 2)]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "reasoning", text: "（推理内容已隐藏）", count: 3, timestamp: at(0) }),
    ]);
  });

  it("strips ANSI escapes from banner lines and tool output", () => {
    const esc = String.fromCharCode(27);
    const transcript = parseAgentTranscript([
      log("stdout", `${esc}[0m┌  Credentials ${esc}[90m~/auth.json`, 0),
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls" } }] },
      }), 1),
      log("stdout", JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: `${esc}[41mfail${esc}[0m` }] },
      }), 2),
    ]);
    expect(transcript).toEqual([
      expect.objectContaining({ kind: "raw", message: "┌  Credentials ~/auth.json" }),
      expect.objectContaining({ kind: "tool", command: "ls", output: "fail" }),
    ]);
  });

  it("lifts a bash command out of the input preview and keeps the other keys", () => {
    const [item] = parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{
          type: "tool_use", id: "toolu_5", name: "Bash",
          input: { command: "pnpm test", description: "run tests", timeout: 600000 },
        }] },
      }), 0),
    ]);
    expect(item).toEqual(expect.objectContaining({ kind: "tool", title: "Bash", command: "pnpm test" }));
    const input = (item as { input?: string }).input ?? "";
    expect(input).toContain("run tests");
    expect(input).not.toContain("pnpm test");
  });

  it("lifts the command out of an opencode bash part too", () => {
    expect(parseAgentTranscript([
      log("stdout", JSON.stringify({
        type: "tool_use",
        part: {
          type: "tool", tool: "bash", callID: "call_9",
          state: { status: "completed", input: { command: "git status", description: "check" }, output: "clean" },
        },
      }), 0),
    ])).toEqual([
      expect.objectContaining({ kind: "tool", tool: "bash", command: "git status", output: "clean" }),
    ]);
  });
});

describe("versioned Codex usage", () => {
  const version = log("system", CODEX_USAGE_V2_LOG, 0);
  const start = { inputTokens: 100, outputTokens: 30, cachedInputTokens: 70, reasoningOutputTokens: 10, totalTokens: 130 };
  const marker = log("system", codexUsageBaselineLog("thread-a", start), 1);
  const frame = (source: string, input: number, output: number, cached: number, reasoning: number, total?: unknown) =>
    log("stdout", JSON.stringify({ type: "turn.completed", thread_id: source, usage: {
      input_tokens: input, output_tokens: output, cached_input_tokens: cached,
      reasoning_output_tokens: reasoning, total_tokens: total,
    } }), 3);

  it("counts cached input and reasoning once while retaining their details, including per-turn deltas", () => {
    const first = frame("thread-a", 100, 30, 70, 10);
    const second = frame("thread-a", 120, 40, 75, 13, 160);
    const summary = parseAgentTokenUsage([version, first, second, second]);
    expect(summary.samples).toHaveLength(2);
    expect(summary.samples[0]).toMatchObject(start);
    expect(summary.samples[1]).toMatchObject({ inputTokens: 20, outputTokens: 10, cachedInputTokens: 5,
      reasoningOutputTokens: 3, totalTokens: 30 });
    expect(summary.total).toMatchObject({ totalTokens: 160, cachedInputTokens: 75, reasoningOutputTokens: 13 });
    expect(parseAgentTokenUsage([first]).total.totalTokens).toBe(140);
    expect(agentTokenUsageBaseline([version, first]).codexUsageV2).toBeUndefined();
  });

  it("prefers an explicit count including zero, and preserves the independent-cache and other runner conventions", () => {
    const count = (value: unknown) => parseAgentTokenUsage([version, frame("thread-a", 40, 10, 12, 3, value)]).total.totalTokens;
    expect(count("51")).toBe(51);
    expect(count(0)).toBe(0);
    expect(count(-1)).toBe(50);
    expect(count(8.5)).toBe(50);
    const other = parseAgentTokenUsage([version,
      log("stdout", JSON.stringify({ type: "result", usage: {
        input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 30, cache_creation_input_tokens: 4,
      } }), 1),
      log("stdout", JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens: {
        input: 7, output: 3, reasoning: 2, cache: { read: 20, write: 4 },
      } } }), 2),
      log("stdout", JSON.stringify({ type: "other", usage: { input_tokens: 7, output_tokens: 3, reasoning: 2 } }), 3),
    ]);
    expect(other.samples.map(sample => sample.totalTokens)).toEqual([49, 36, 12]);
  });

  it("uses the measured start once, even after replay, and gives the browser the same delta without exposing hidden threads", () => {
    const prior = [frame("thread-a", 70, 30, 60, 8)];
    const first = log("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-a", model: "fixture" }), 2);
    const turn = log("stdout", '{"type":"turn.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}', 3);
    const end = frame("thread-a", 120, 40, 75, 13);
    const current = [version, marker, first, turn, end, marker, end];
    const visible = current.filter(row => !isCodexUsageLog(row));
    const baseline = agentTokenUsageBaseline(prior, current, visible);
    const summary = parseAgentTokenUsage(current, { baselineLogs: prior });
    expect(summary.samples).toHaveLength(1);
    expect(summary.samples[0]).toMatchObject({ model: "fixture", totalTokens: 30, reasoningOutputTokens: 3 });
    expect(parseAgentTokenUsage(visible, { baseline })).toEqual(summary);
    expect(parseAgentTurns(visible, { baseline })[0]?.usage).toEqual(summary.total);
    expect(parseAgentTranscript(current)).toEqual(parseAgentTranscript(visible));
    expect(agentTokenUsageBaseline(prior, current, [])).toEqual({ previousBySource: [], modelBySource: [], codexUsageV2: true });
    expect(parseAgentTokenUsage(current).total).toEqual(summary.total);
  });

  it("isolates the current thread and does not disturb split output, model or phase", () => {
    const baseline = agentTokenUsageBaseline([frame("thread-b", 10, 5, 3, 1, 15)]);
    const initial = createAgentTokenUsageParserState(baseline.previousBySource, [{ source: "thread-a", model: "fixture" }]);
    const split = frame("thread-a", 120, 40, 75, 13).message;
    let state = ingestAgentTokenUsageLog(log("system", tokenUsagePhaseLog("compare"), 0), initial).state;
    state = ingestAgentTokenUsageLog(log("stdout", split.slice(0, 22), 1), state).state;
    state = ingestAgentTokenUsageLog(marker, state).state;
    const result = ingestAgentTokenUsageLog(log("stdout", split.slice(22), 2), state);
    expect(result.increments[0]).toMatchObject({ phase: "compare", model: "fixture", totalTokens: 30 });
    const next = ingestAgentTokenUsageLog(frame("thread-b", 20, 6, 3, 1), result.state);
    expect(next.increments[0]?.totalTokens).toBe(11);
    expect(ingestAgentTokenUsageLog(frame("fresh", 120, 40, 75, 13), next.state).increments[0]?.totalTokens).toBe(160);
  });

  it("carries the acknowledged parent into a fork but not into an unrelated text fallback", () => {
    const prior = [frame("thread-a", 70, 30, 60, 8)];
    const fork = [version, marker, log("stdout", codexForkFrame("child", "thread-a"), 2), frame("child", 120, 40, 75, 13)];
    const visible = fork.filter(row => !isCodexUsageLog(row));
    const baseline = agentTokenUsageBaseline(prior, fork, visible);
    expect(parseAgentTokenUsage(visible, { baseline }).total.totalTokens).toBe(30);
    const fresh = [frame("fresh", 120, 40, 75, 13)];
    const fallback = agentTokenUsageBaseline(prior, [version, ...fresh], fresh);
    expect(fallback.previousBySource).toEqual([]);
    expect(parseAgentTokenUsage(fresh, { baseline: fallback }).total.totalTokens).toBe(160);
  });

  it("does not interpret a legacy reasoning surplus alone as a reset", () => {
    const prior = [frame("thread-a", 100, 30, 70, 10)];
    const delta = (current: AgentLog) => parseAgentTokenUsage([version, current], { baselineLogs: prior }).total.totalTokens;
    expect(delta(frame("thread-a", 102, 31, 70, 11))).toBe(3);
    expect(delta(frame("thread-a", 5, 2, 2, 1))).toBe(7);
    expect(delta(frame("thread-a", 0, 0, 0, 0))).toBe(0);
  });

  it("ignores runner-supplied, quoted or malformed markers", () => {
    const end = frame("thread-a", 120, 40, 75, 13);
    for (const fake of [log("stdout", marker.message, 0), log("stderr", marker.message, 0),
      log("system", "other " + marker.message, 0), log("system", marker.message.replace('"totalTokens":130', '"totalTokens":99'), 0)]) {
      expect(parseAgentTokenUsage([fake, end]).total.totalTokens).toBe(173);
    }
    expect(() => codexUsageBaselineLog("thread\na", start)).toThrow();
    expect(() => codexUsageBaselineLog("thread-a", { ...start, cachedInputTokens: 101 })).toThrow();
  });
});

describe("forked Codex sessions (review-view-design §17.2)", () => {
  const log = (message: string, at: number): AgentLog => ({
    id: `l${at}`, taskId: "t", stream: "stdout", message, timestamp: new Date(Date.UTC(2026, 10, 9, 0, 0, at)).toISOString(),
  }) as AgentLog;
  const usage = (input: number, output: number) => JSON.stringify({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } });

  it("records the fork only after stdout identifies the child", () => {
    expect(codexForkFrameForOutput(usage(900, 50), "parent")).toBeUndefined();
    expect(codexForkFrameForOutput('{"type":"thread.started","thread_id":"child"}\n' + usage(900, 50), "parent"))
      .toBe(codexForkFrame("child", "parent"));
  });

  it("counts a fork's cumulative usage from where its parent stood", () => {
    const logs = [
      log(`${JSON.stringify({ type: "thread.started", thread_id: "parent" })}\n`, 1),
      log(`${usage(800, 40)}\n`, 2),
      log(codexForkFrame("child", "parent"), 3),
      log(`${JSON.stringify({ type: "thread.started", thread_id: "child" })}\n`, 4),
      // Codex reports the parent's 800 / 40 plus this turn's 100 / 10.
      log(`${usage(900, 50)}\n`, 5),
    ];
    const summary = parseAgentTokenUsage(logs);
    expect(summary.samples.map((sample) => [sample.source, sample.inputTokens, sample.outputTokens])).toEqual([
      ["parent", 800, 40],
      ["child", 100, 10],
    ]);
    expect(summary.total.totalTokens).toBe(950);
  });

  it("counts a fork in full when the parent's usage is unknown, and shows the fork in the transcript", () => {
    const logs = [
      log(codexForkFrame("child", "elsewhere"), 1),
      log(`${JSON.stringify({ type: "thread.started", thread_id: "child" })}\n`, 2),
      log(`${usage(900, 50)}\n`, 3),
    ];
    expect(parseAgentTokenUsage(logs).total.totalTokens).toBe(950);
    expect(parseAgentTranscript(logs)[0]).toMatchObject({ kind: "event", label: "thread.forked", message: "会话分叉自 elsewhere" });
  });
});

// !662 review: an AX Guest frame carries all the output gathered since the last one, so one log row can hold hundreds of
// thousands of short lines; the parser appends its items one by one (a spread call would exceed the argument limit).
describe("parseAgentTranscript on one row of very many lines (!662 review)", () => {
  it("still finds the final answer after 300 000 short lines in a single stdout row", async () => {
    const { finalAssistantMessage, parseAgentTranscript } = await import("../packages/shared/src/agent-transcript.ts");
    const answer = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "final answer" } })}\n`;
    const message = `${"x\n".repeat(300_000)}${answer}`;
    const timestamp = "2026-12-01T00:00:00.000Z";
    expect(finalAssistantMessage(parseAgentTranscript([{ stream: "stdout", message, timestamp }]))).toBe("final answer");
  });
});
