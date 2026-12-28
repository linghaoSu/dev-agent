import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { CodeBlock } from "../apps/web/src/components/ai-elements/code-block.tsx";
import { MarkdownCode } from "../apps/web/src/components/ai-elements/markdown.tsx";
import { BrowserArtifactsPanel, RawLogStream, TokenUsagePanel, TranscriptStream, turnStaysOpen } from "../apps/web/src/App.tsx";
import type { AgentLog } from "../apps/web/src/api.ts";
import type { AgentTranscriptItem } from "../packages/shared/src/index.ts";
import { parseAgentTranscript } from "../packages/shared/src/agent-transcript.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("task transcript rendering", () => {
  it("shows saved PTY screens in both views without rendering cursor commands or fragmented text", () => {
    const logs = ["\u001b[?2026h\u001b", "[3;1H我\u001b[3;3H会\u001b[?2026l"].map((message, index) => ({
      id: `pty-${index}`, taskId: "task-1", stream: "stdout" as const, message, timestamp: timestamp(index),
    }));
    const raw = renderToStaticMarkup(createElement(RawLogStream, { logs }));
    const transcript = renderToStaticMarkup(createElement(TranscriptStream, { items: parseAgentTranscript(logs, { terminalOutput: true }) }));
    for (const html of [raw, transcript]) {
      expect(html).toContain("最后保存状态");
      expect(html).toContain("正在还原终端画面");
      expect(html).not.toContain("[3;1H");
      expect(html).not.toContain("\u001b");
      expect(html.match(/aria-label="保存的终端画面"/g)).toHaveLength(1);
    }
    expect(transcript).toContain("终端输出");
  });

  /**
   * Agent prose is markdown (76 of 131 sampled live messages contained some),
   * rendered by a lazily-loaded Streamdown. Lazy means SSR and the first paint
   * show the plain-text fallback — that fallback must carry the FULL text, or
   * the most-read part of the transcript blanks out on every load and stays
   * blank if the chunk fails to fetch.
   */
  it("renders agent prose readably before the markdown chunk loads", () => {
    const message = "## 修复计划\n\n先读 `auth.ts`，再核对 TTL。\n\n- PLAN-1\n- PLAN-2";
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind: "assistant", message, timestamp: timestamp(0) }],
    }));

    expect(html).toContain("修复计划");
    expect(html).toContain("auth.ts");
    expect(html).toContain("PLAN-2");
    expect(html).toContain("whitespace-pre-wrap");
  });

  /**
   * Every task opens with a run of bookkeeping lines — six `system` rows
   * before the agent says a word. Same-label runs fold into one row with a
   * line per entry; a `gitlab` line between two `system` lines splits them, so
   * the timeline still shows the interleaving.
   */
  it("folds consecutive same-label system rows into one block, split by other labels", () => {
    const ev = (label: string, message: string, i: number): AgentTranscriptItem =>
      ({ kind: "event", label, message, stream: label === "gitlab" ? "gitlab" : "system", timestamp: timestamp(i) });
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        ev("system", "Starting SLASH_REVIEW with opencode", 0),
        ev("system", "Preparing merge request workspace", 1),
        ev("gitlab", "Created GitLab status note 1", 2),
        ev("system", "legacy-skill-pack probe: available", 3),
        ev("system", "Checking opencode auth", 4),
        ev("system", "Routing through proxy", 5),
        { kind: "assistant", message: "开始。", timestamp: timestamp(6) },
      ],
    }));
    const articles = html.match(/<article/g)?.length;
    // system×2, gitlab×1 (lone → ordinary row), system×3, assistant.
    expect(articles).toBe(4);
    expect(html).toContain("2 条");
    expect(html).toContain("3 条");
    expect(html).toContain("Routing through proxy");
    expect(html).not.toContain("1 条");
  });

  /**
   * A transcript of thirty rows all titled "执行命令" tells an operator
   * nothing. Codex ships no semantic field on `command_execution`, so the row
   * title is derived from the command — and when it cannot be read, the
   * generic label must stand rather than a guess appearing.
   */
  it("titles a command row with what the command was for", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        { kind: "command", command: "/bin/bash -lc 'rtk rg -n \"loadConfig\" apps'", exitCode: 0, output: "", status: "succeeded", timestamp: timestamp(0) },
        { kind: "command", command: "/bin/bash -lc 'rtk git diff --stat origin/main...HEAD'", exitCode: 0, output: "", status: "succeeded", timestamp: timestamp(1) },
        { kind: "command", command: "/bin/bash -lc 'for k in A B; do printf x; done'", exitCode: 0, output: "", status: "succeeded", timestamp: timestamp(2) },
      ],
    }));

    expect(html).toContain("搜索代码");
    expect(html).toContain("loadConfig");
    expect(html).toContain("查看差异");
    // Unreadable shell keeps the generic label.
    expect(html).toContain("执行命令");
  });

  it("renders command output as a terminal block with its exit status", () => {
    const items: AgentTranscriptItem[] = [
      {
        kind: "command",
        command: "web_search",
        exitCode: 0,
        output: "found task evidence",
        status: "succeeded",
        timestamp: timestamp(0),
      },
    ];

    const html = renderToStaticMarkup(createElement(TranscriptStream, { items }));

    expect(html).toContain("transcript-item border-b border-border-subtle/60 last:border-b-0 command succeeded");
    expect(html).toContain("web_search");
    // The exit code is the one fact that must never cost a click, so it is on
    // the header line. A succeeded command's stdout is rarely read, so it sits
    // behind a fold labelled with its line count.
    expect(html).toContain("exit 0");
    expect(html).toContain("输出");
    expect(html).toContain("1 行");
  });

  it("caps tall command output rather than letting one step take the page", () => {
    const output = Array.from({ length: 300 }, (_, index) => `line ${index}`).join("\n");
    const items: AgentTranscriptItem[] = [
      { kind: "command", command: "pnpm test", exitCode: 1, output, status: "failed", timestamp: timestamp(0) },
    ];

    const html = renderToStaticMarkup(createElement(TranscriptStream, { items }));

    // A FAILED command opens its output by default — that output is the reason
    // it failed — but the frame is height-capped so one noisy step cannot take
    // the page, and the full text stays in the DOM (searchable, copyable).
    expect(html).toContain("line 299");
    expect(html).toContain("max-h-72 overflow-auto");
    expect(html).toContain("exit 1");
    expect(html).toContain("300 行");
  });

  /**
   * Shiki highlights in an effect, so the first paint — and every SSR render —
   * shows plain text. That fallback must stay: a code block that renders empty
   * until an async grammar resolves would blank the most-read part of the
   * transcript on every load, and blank it permanently if the import fails.
   */
  it("renders command text without waiting for syntax highlighting", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{
        kind: "command",
        command: "pnpm vitest run tests/ui-transcript-render.test.ts",
        exitCode: 0,
        output: "ok",
        status: "succeeded",
        timestamp: timestamp(0),
      }],
    }));

    expect(html).toContain("pnpm vitest run tests/ui-transcript-render.test.ts");
    expect(html).toContain("data-language=\"bash\"");
  });

  it("shows short reasoning in place and folds only a long chain", () => {    const short = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind: "reasoning", text: "Weighing the two parser approaches", timestamp: timestamp(0) }],
    }));

    expect(short).toContain("transcript-item border-b border-border-subtle/60 last:border-b-0 reasoning");
    expect(short).toContain("推理摘要");
    // The summary is usually the most useful line on screen; hiding it behind
    // a click is what made the old transcript unreadable.
    expect(short).toContain("Weighing the two parser approaches");

    const long = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{
        kind: "reasoning",
        text: Array.from({ length: 12 }, (_, index) => `thought ${index}`).join("\n"),
        timestamp: timestamp(0),
      }],
    }));

    // Long chains fold. A flat `items` list is treated as a live turn, so the
    // fold is open while streaming.
    expect(long).toContain("data-slot=\"collapsible-trigger\"");
    expect(long).toContain("thought 11");
    // Reasoning is content: the fold starts OPEN so nothing the model said is
    // hidden behind a click, on a live turn or a finished one.
    expect(long).toContain("thought 0");
  });

  /**
   * Every Claude run behind a custom base URL emits thinking blocks with empty
   * text — 56 of them in one sampled task. They are evidence that the model
   * thought, so the row stays, but as one compact counted line instead of 56
   * identical folds saying nothing.
   */
  it("collapses empty thinking blocks into one counted line", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind: "reasoning", text: "（推理内容已隐藏）", count: 56, timestamp: timestamp(0) }],
    }));

    expect(html).toContain("推理（内容未返回）");
    expect(html).toContain("× 56");
    // No fold, and never the parser's placeholder text verbatim.
    expect(html).not.toContain("（推理内容已隐藏）");
    expect(html).not.toContain("data-slot=\"collapsible-trigger\"");
  });

  /**
   * Background-task lifecycle frames are the runner talking to itself. They
   * belong in the timeline (a backgrounded task is real work) but as one muted
   * line with a hollow marker, not a step that reports an outcome.
   */
  it("renders system notices as one muted line", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{
        kind: "notice",
        label: "后台任务",
        message: "已启动 · 收集测试覆盖率",
        stream: "stdout",
        timestamp: timestamp(0),
      }],
    }));

    expect(html).toContain("后台任务");
    expect(html).toContain("已启动 · 收集测试覆盖率");
    expect(html).toContain("text-[11.5px] text-fg-faint");
  });

  /**
   * An opencode `bash` call carries its command as a tool argument. Rendered
   * as a key/value cell it wrapped the whole invocation into four lines of
   * truncated text under a "工具调用" label — it is a command line, so it gets
   * the same terminal block a command row does.
   */
  it("renders a shell tool call as a terminal line, not a truncated argument", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{
        id: "t#0",
        index: 0,
        startedAt: timestamp(0),
        status: "running" as const,
        items: [{
          kind: "tool",
          title: "bash",
          tool: "bash",
          command: "pnpm vitest run tests/agent-transcript.test.ts",
          input: "{\"description\":\"跑解析器测试\"}",
          output: "",
          status: "succeeded",
          timestamp: timestamp(0),
        }],
      }],
    }));

    expect(html).toContain("bash");
    expect(html).toContain("bg-code-bg");
    expect(html).toContain("pnpm vitest run tests/agent-transcript.test.ts");
    // The remaining arguments still show; only the command moved out.
    expect(html).toContain("description");
  });

  /**
   * `opencode auth list` and every tool that paints its output leak SGR codes
   * into the log. Printed verbatim they showed up as `[0m` litter in the
   * middle of the text.
   */
  it("strips ANSI escapes from raw output rows", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{
        kind: "raw",
        message: "\u001b[0m┌  Credentials \u001b[90m~/.local/share/opencode/auth.json\u001b[0m\n└  2 credentials",
        reason: "plain_text",
        stream: "stdout",
        timestamp: timestamp(0),
      }],
    }));

    expect(html).not.toContain("\u001b");
    expect(html).toContain("2 credentials");
    // A merged banner is output, not a parser failure — "plain text" named the
    // fallback rather than the thing on screen.
    expect(html).toContain("输出");
    expect(html).not.toContain("plain text");
  });

  /**
   * `opencode --print-logs` stamps every stderr line with its own header. The
   * timestamp and run id are already on the row, so only the level is new.
   */
  it("reduces an opencode log header to a level chip", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{
        kind: "event",
        label: "stderr",
        message: "timestamp=2026-09-01T02:03:04 level=INFO run=abc123 server listening",
        stream: "stderr",
        timestamp: timestamp(0),
      }],
    }));

    expect(html).toContain("INFO");
    expect(html).toContain("server listening");
    expect(html).not.toContain("run=abc123");
  });

  /**
   * `MR_ASSIGNED_REVIEW` / `MR_UPDATED_REVIEW` trigger reviews without a
   * review COMMAND, so `isReviewTask` is false and the agent's structured
   * verdict was shown as a wall of raw JSON. The payload's shape is what makes
   * it a review; the flag only picks the title wording.
   */
  it("renders a review payload by shape even when the task carries no review command", () => {
    const message = JSON.stringify({
      changeSummary: "重构了解析器",
      comments: [{ body: "这里会漏掉空 thinking 块", path: "src/a.ts", line: 12, severity: "high" }],
    });

    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind: "assistant", message, timestamp: timestamp(0) }],
    }));

    expect(html).toContain("重构了解析器");
    expect(html).toContain("这里会漏掉空 thinking 块");
    expect(html).toContain("src/a.ts:12");
    expect(html).not.toContain("changeSummary");
  });

  /**
   * A raw GitLab discussion list from `/ask` also has `comments[]` with
   * `path`/`line`/`body`; rendering it as a review hid the id, author, link
   * and `total`. Without `changeSummary`, only review-only fields
   * (`category`/`severity`) may claim the shape.
   */
  it("leaves GitLab-API-shaped comment data as raw JSON instead of a review", () => {
    const message = JSON.stringify({
      comments: [{ id: 4107, path: "src/a.ts", line: 12, title: "x", body: "看看", user: "sample-maintainer", html_url: "https://gitlab/x" }],
      total: 1,
    });
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind: "assistant", message, timestamp: timestamp(0) }],
    }));
    expect(html).toContain("html_url");
    expect(html).toContain("4107");
    expect(html).not.toContain("评审意见");
  });

  /**
   * The server accepts unknown top-level fields on a review payload
   * (`schemaVersion`, `metrics`, …), so the console must not reject on them —
   * doing so kept real published reviews rendered as raw JSON.
   */
  it("renders a review payload that carries extra unknown top-level fields", () => {
    const message = JSON.stringify({
      changeSummary: "包含额外未知字段的载荷",
      schemaVersion: 3,
      generatedBy: "legacy-skill-pack",
      comments: [{ body: "两个 worker 可能同时写入同一 task 行。", path: "apps/server/src/worker.ts", line: 1940 }],
      metrics: { durationMs: 41_200 },
    });

    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind: "assistant", message, timestamp: timestamp(0) }],
    }));

    expect(html).toContain("包含额外未知字段的载荷");
    expect(html).not.toContain("schemaVersion");
  });

  /**
   * Streamdown ships its own stylesheet and nothing else pulls it in, so its
   * incremental-reveal chrome rendered unstyled. It is keyframes only, which
   * is why importing it does not fight the app's own prose overrides.
   */
  it("loads Streamdown's stylesheet", () => {
    const css = readFileSync(new URL("../apps/web/src/tailwind.css", import.meta.url), "utf8");

    expect(css).toContain("@import \"streamdown/styles.css\";");
  });


  /**
   * Streamdown renders fenced code with its own header (language label plus
   * copy/download buttons in shadcn tokens) and no highlighting at all — its
   * highlighter lives in the uninstalled `@streamdown/code` plugin. Fences
   * must go through the app's own CodeBlock instead, so a ```json in agent
   * prose looks like every other code surface in the transcript.
   */
  it("routes fenced markdown code through the app's own CodeBlock", () => {
    const source = readFileSync(new URL("../apps/web/src/components/ai-elements/markdown.tsx", import.meta.url), "utf8");

    expect(source).toContain("controls={{ code: false }}");
    expect(source).toContain("components={privateAnswer ? PRIVATE_COMPONENTS : COMPONENTS}");
    expect(source).toContain("const PRIVATE_COMPONENTS = { ...COMPONENTS, a: PrivateAnchor }");

    const html = renderToStaticMarkup(createElement(MarkdownCode, {
      "data-block": "true",
      className: "language-json",
      children: "{\"ok\": true}",
    }));

    expect(html).toContain("data-language=\"json\"");
    expect(html).toContain("bg-code-bg");
    // Streamdown's own chrome must not appear alongside it.
    expect(html).not.toContain("data-streamdown");
    // The language tag is readable without hovering.
    expect(html).toContain(">json<");
  });

  it("keeps inline markdown code as a plain pill, not a code block", () => {
    const html = renderToStaticMarkup(createElement(MarkdownCode, {
      className: undefined,
      children: "auth.ts",
    }));

    expect(html).toBe("<code>auth.ts</code>");
  });

  /**
   * Tool/command output is rendered with language "text": there is nothing to
   * announce, and a "text" badge on every output block would be pure noise.
   */
  it("omits the language tag for plain output blocks", () => {
    const html = renderToStaticMarkup(createElement(CodeBlock, {
      code: "found task evidence",
      language: "text",
    }));

    expect(html).not.toContain(">text<");
  });

  /**
   * Completed turns collapse by default, so the turn header is the ONLY way
   * back into their transcript. Rendering it as a `div` (via Radix `asChild`)
   * gave it no focusability and no Enter/Space handling, putting every
   * earlier turn out of reach for keyboard and screen-reader users.
   */
  it("makes the turn header a real button so a collapsed turn can be reopened", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{
        id: "t#0",
        index: 0,
        startedAt: timestamp(0),
        completedAt: timestamp(4),
        status: "completed" as const,
        items: [{ kind: "command" as const, command: "early step", output: "", status: "succeeded" as const, timestamp: timestamp(1) }],
      }],
    }));

    // The trigger is a native button with the turn name as its label, so it
    // is focusable and operable without a pointer.
    expect(html).toMatch(/<button[^>]*data-slot="collapsible-trigger"/);
    expect(html).toContain("轮次 1");
    expect(html).toContain("aria-expanded");
  });

  it("renders turn groups with step count and status, collapsing completed turns", () => {
    const turns = [
      {
        id: "thread-a#0",
        index: 0,
        startedAt: timestamp(0),
        completedAt: timestamp(4),
        status: "completed" as const,
        items: [
          { kind: "command" as const, command: "early step", output: "", status: "succeeded" as const, timestamp: timestamp(1) },
        ],
      },
      {
        id: "thread-a#1",
        index: 1,
        startedAt: timestamp(5),
        status: "running" as const,
        items: [
          { kind: "command" as const, command: "current step", output: "", status: "running" as const, timestamp: timestamp(6) },
        ],
      },
    ];

    const html = renderToStaticMarkup(createElement(TranscriptStream, { turns }));

    expect(html).toContain("轮次 1");
    expect(html).toContain("轮次 2");
    expect(html).toContain("1 步");
    // The finished turn is folded away; only the live one shows its steps.
    expect(html).not.toContain("early step");
    expect(html).toContain("current step");
    expect(html).toContain("进行中");
  });

  it("renders file_change tool results as a per-file list", () => {
    const items: AgentTranscriptItem[] = [
      {
        kind: "tool",
        title: "workspace/file_change",
        tool: "file_change",
        provider: "workspace",
        output: "add: src/new.ts\ndelete: src/old.ts",
        changes: [
          { kind: "add", path: "src/new.ts" },
          { kind: "delete", path: "src/old.ts" },
        ],
        status: "succeeded",
        timestamp: timestamp(0),
      },
      // Same items rendered inside an open turn, since a tool's file list
      // lives in collapsed Collapsible content that SSR omits when closed.
    ];

    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{ id: "t#0", index: 0, startedAt: timestamp(0), status: "running" as const, items }],
    }));

    // The provider-qualified title identifies the tool; a bare name is
    // ambiguous once two providers expose the same one.
    expect(html).toContain("workspace/file_change");
    expect(html).toContain("已完成");
    expect(html).toContain("src/new.ts");
    expect(html).toContain("src/old.ts");
  });

  it("renders tool calls and subagents as distinct terminal timeline rows", () => {
    const items: AgentTranscriptItem[] = [
      {
        kind: "tool",
        title: "gitlab/get_merge_request",
        tool: "get_merge_request",
        provider: "gitlab",
        input: "{\n  \"iid\": 822\n}",
        output: "MR title",
        status: "succeeded",
        timestamp: timestamp(0),
      },
      {
        kind: "subagent",
        action: "spawn_agent",
        agentThreads: ["thread-child"],
        agents: [{ threadId: "thread-child", status: "running", message: "Collecting references" }],
        prompt: "Inspect terminal rendering",
        status: "succeeded",
        timestamp: timestamp(1),
      },
    ];

    const html = renderToStaticMarkup(createElement(TranscriptStream, { items }));

    // Every row wears the same chrome — a Chinese act label plus the row's own
    // metadata — so the kind is carried by the article class, not by bespoke
    // per-kind framing.
    expect(html).toContain("transcript-item border-b border-border-subtle/60 last:border-b-0 tool succeeded");
    expect(html).toContain("gitlab/get_merge_request");
    expect(html).toContain("已完成");
    expect(html).toContain("transcript-item border-b border-border-subtle/60 last:border-b-0 subagent succeeded");
    expect(html).toContain("Spawned subagent");
    expect(html).toContain("thread-child");
  });

  /**
   * Every field the parser produces for a subagent must reach the screen. An
   * earlier rewrite of this view silently dropped `agentThreads` and each
   * agent's `message`, which is the only record of what a delegated agent was
   * doing — a rendering regression that loses data, not just polish.
   */
  /**
   * Every live `wait` frame arrives with empty receivers, states and prompt,
   * so the stream alone can only report that a delegation happened. The
   * server recovers the child threads from the runner's rollout files, and
   * THAT is what has to reach the screen — otherwise the row stays a title
   * with nothing under it.
   */
  it("renders subagent work recovered from the runner's rollout files", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{
        id: "t#0",
        index: 0,
        startedAt: timestamp(0),
        status: "running" as const,
        items: [{
          kind: "subagent" as const,
          action: "wait",
          senderThreadId: "thread-root",
          agentThreads: [],
          agents: [],
          status: "succeeded" as const,
          timestamp: timestamp(0),
        }],
      }],
      subagentThreads: [{
        threadId: "child-a",
        parentThreadId: "thread-root",
        nickname: "Hubble",
        agentPath: "/root/correctness_review",
        messages: [{ kind: "message" as const, text: "定位 popover 定位链路", timestamp: timestamp(1) }],
      }],
    }));

    expect(html).toContain("Hubble");
    // The agent definition path is the closest thing Codex gives to a role.
    expect(html).toContain("correctness review");
  });


  /**
   * Every live `wait` frame is empty, so the stream cannot say which wait
   * waited for which child. Rendering the recovered list under each `wait`
   * repeated the same work N times and implied a per-wait relationship the
   * data does not support — it belongs to the first delegation only.
   */
  it("shows recovered subagents once, not under every wait row", () => {
    const wait = (offset: number) => ({
      kind: "subagent" as const,
      action: "wait",
      senderThreadId: "thread-root",
      agentThreads: [],
      agents: [],
      status: "succeeded" as const,
      timestamp: timestamp(offset),
    });

    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{
        id: "t#0",
        index: 0,
        startedAt: timestamp(0),
        status: "running" as const,
        items: [wait(0), wait(1), wait(2)],
      }],
      subagentThreads: [{
        threadId: "child-a",
        parentThreadId: "thread-root",
        nickname: "Hubble",
        agentPath: "/root/correctness_review",
        messages: [{ kind: "message" as const, text: "定位 popover 定位链路", timestamp: timestamp(1) }],
      }],
    }));

    expect(html.match(/Hubble/g)).toHaveLength(1);
    // The other two waits still render, with what the stream did report.
    expect(html.match(/来自 thread-root/g)).toHaveLength(2);
  });

  /**
   * The common delegation shape is `spawn_agent` (which carries the delegate
   * ids) followed by an empty `wait`. The anchor used to be the FIRST subagent
   * row regardless, but the body renders the recovered list only for a row the
   * stream said nothing about — so the spawn row swallowed the anchor and
   * declined to render, and the wait row never got the data.
   */
  it("anchors recovered subagents on a wait row when the first delegation carries state", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{
        id: "t#0",
        index: 0,
        startedAt: timestamp(0),
        status: "running" as const,
        items: [
          {
            kind: "subagent" as const,
            action: "spawn_agent",
            senderThreadId: "thread-root",
            agentThreads: ["child-a"],
            agents: [],
            status: "succeeded" as const,
            timestamp: timestamp(0),
          },
          {
            kind: "subagent" as const,
            action: "wait",
            senderThreadId: "thread-root",
            agentThreads: [],
            agents: [],
            status: "succeeded" as const,
            timestamp: timestamp(1),
          },
        ],
      }],
      subagentThreads: [{
        threadId: "child-a",
        parentThreadId: "thread-root",
        nickname: "Hubble",
        agentPath: "/root/correctness_review",
        messages: [{ kind: "message" as const, text: "定位 popover 定位链路", timestamp: timestamp(2) }],
      }],
    }));

    expect(html.match(/Hubble/g)).toHaveLength(1);
    // Each child is a collapsed fold, so SSR emits its header but not the
    // messages inside; the role read off the agent path is the header.
    expect(html).toContain("correctness review");
    // The spawn row still shows what the stream did report.
    expect(html).toContain("child-a");
  });

  /**
   * Radix reads `defaultOpen` only on mount and a turn's id is stable, so once
   * a second turn appeared the first stayed expanded for the rest of the run —
   * a long task ended up showing its entire history. `TurnGroup` now holds the
   * open state and re-syncs it when this policy's answer changes.
   *
   * The re-sync itself needs a DOM to observe and these tests are
   * server-rendered, so what is pinned here is the policy: the answer for a
   * given turn MUST change as later turns arrive, which is precisely what the
   * mount-once reading could not see.
   */
  it("stops keeping an earlier turn open once a later one arrives", () => {
    const turn = (status: "running" | "completed") => ({
      id: "t#0",
      index: 0,
      startedAt: timestamp(0),
      status,
      items: [],
    });

    // Sole turn: open, whether or not it is still working.
    expect(turnStaysOpen(turn("running"), 0, 1)).toBe(true);
    expect(turnStaysOpen(turn("completed"), 0, 1)).toBe(true);
    // A second turn arrives: the finished first turn collapses...
    expect(turnStaysOpen(turn("completed"), 0, 2)).toBe(false);
    // ...but one still working stays open wherever it sits.
    expect(turnStaysOpen(turn("running"), 0, 2)).toBe(true);
    // The newest turn is always open.
    expect(turnStaysOpen(turn("completed"), 1, 2)).toBe(true);
  });

  it("renders every subagent field the parser produces", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        {
          kind: "subagent",
          action: "spawn_agent",
          agentThreads: ["thread-child", "thread-orphan"],
          agents: [
            { threadId: "thread-child", status: "running", message: "Collecting references", nickname: "scout", role: "researcher" },
          ],
          prompt: "Inspect terminal rendering",
          status: "succeeded",
          timestamp: timestamp(0),
        },
      ],
    }));

    expect(html).toContain("Inspect terminal rendering");
    expect(html).toContain("scout");
    expect(html).toContain("researcher");
    expect(html).toContain("Collecting references");
    expect(html).toContain("running");
    // A handed-off thread with no reported state is still evidence of the
    // hand-off and must not disappear.
    expect(html).toContain("thread-orphan");
    // ...but a thread present in BOTH `agent_threads` and `agents_states` is
    // ONE delegate, rendered once under the state the runner reported (here,
    // its nickname). Listing it in both places made every delegation look
    // doubled.
    expect(html.match(/scout/g)).toHaveLength(1);
    expect(html).not.toContain("thread-child");
  });

  it("only replaces explicit artifact notices in unstructured assistant prose", () => {
    const path = "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/screenshots/a55e66e2-5939-4ea7-9a85-aa0e8a9e42bb.png";
    const notice = "已核验。截图已保存至任务产物 ![截图](" + path + ")。";
    const render = (kind: "assistant" | "user", message: string) => renderToStaticMarkup(createElement(TranscriptStream, {
      items: [{ kind, message, timestamp: timestamp(1) }],
    }));
    const assistant = render("assistant", notice);
    expect(assistant).toContain("已核验。");
    expect(assistant).toContain("截图不可用或已过期");
    expect(assistant).not.toContain(path);
    expect(render("user", notice)).toContain(path);
    expect(render("assistant", "源码示例 `" + path + "`")).toContain(path);
    const split = "录制目录 `" + path.replace("screenshots/", "`，截图 `screenshots/") + "`，视频 `videos/session.webm`";
    const rendered = render("assistant", split);
    expect(rendered).toContain("视频不可用或已过期");
    expect(rendered).toContain("截图不可用或已过期");
    expect(rendered).not.toMatch(/sessions\/|screenshots\/|videos\//);
    expect(render("user", split)).toContain("videos/session.webm");
  });

  it("never joins an earlier assistant session to a separate relative recording reference", () => {
    const sessionId = "96166e61-b2ef-46cf-8454-67528fa144cf";
    const shot = "screenshots/a55e66e2-5939-4ea7-9a85-aa0e8a9e42bb.png";
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        { kind: "assistant", message: "录制目录 `sessions/" + sessionId + "/`", timestamp: timestamp(0) },
        { kind: "assistant", message: "截图 `" + shot + "`", timestamp: timestamp(1) },
        { kind: "assistant", message: "`videos/session.webm`", timestamp: timestamp(2) },
      ],
    }));
    expect(html).toContain("视频不可用或已过期");
    expect(html).toContain("截图不可用或已过期");
    expect(html).not.toMatch(/sessions\/|screenshots\/|videos\//);
  });

  it("hides the private screenshot path when no recording manifest is available", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        {
          kind: "browser_action",
          operationId: "op_123_abcd",
          action: "click",
          url: "https://example.com/page",
          status: "succeeded",
          videoTimeMs: 1500,
          screenshotPath: "sessions/s1/screenshots/op_123_abcd.png",
          timestamp: timestamp(0),
        },
      ],
    }));

    expect(html).toContain("op_123_abcd");
    expect(html).toContain("click");
    expect(html).toContain("1.5s");
    expect(html).toContain("https://example.com/page");
    expect(html).not.toContain("sessions/s1/screenshots/op_123_abcd.png");
    expect(html).toContain("截图不可用或已过期");
  });

  it("keeps a tool call's duration visible", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      turns: [{
        id: "t#0",
        index: 0,
        startedAt: timestamp(0),
        status: "running" as const,
        items: [
          {
            kind: "tool" as const,
            title: "gitlab/get_merge_request",
            tool: "get_merge_request",
            output: "MR title",
            durationMs: 2400,
            status: "succeeded" as const,
            timestamp: timestamp(0),
          },
        ],
      }],
    }));

    expect(html).toContain("2.4s");
  });

  it("renders raw log messages without per-row truncation", () => {
    const message = "line one\nline two with a long value that should stay intact";
    const logs: AgentLog[] = [
      {
        id: "log-1",
        taskId: "task-1",
        message,
        stream: "stdout",
        timestamp: timestamp(0),
      },
    ];

    const html = renderToStaticMarkup(createElement(RawLogStream, { logs }));

    expect(html).toContain("line one\nline two with a long value that should stay intact");
    expect(html).not.toContain("...");
  });

  it("renders task token usage totals and samples", () => {
    const html = renderToStaticMarkup(createElement(TokenUsagePanel, {
      tokenUsage: {
        total: {
          inputTokens: 30,
          outputTokens: 15,
          cachedInputTokens: 10,
          totalTokens: 45,
        },
        samples: [
          {
            timestamp: timestamp(0),
            label: "turn.completed",
            inputTokens: 30,
            outputTokens: 15,
            cachedInputTokens: 10,
            totalTokens: 45,
          },
        ],
      },
    }));

    expect(html).toContain("Token 用量");
    expect(html).toContain("turn.completed");
    expect(html).toContain("输入");
    expect(html).toContain("45");
    expect(html).toContain('class="token-usage-details"');
    expect(html).toContain("用量明细");
    expect(html).toContain("1 条");
    expect(html).not.toContain('<details class="token-usage-details" open="">');
    expect(html.indexOf('aria-label="Token 用量合计"')).toBeLessThan(
      html.indexOf('class="token-usage-details"'),
    );
  });

  it("offers on-demand task receipts even without a usage sample and prints no synthetic token total", () => {
    const usageTaskRef = "a".repeat(64);
    const html = renderToStaticMarkup(createElement(TokenUsagePanel, { taskId: "task-1", usageTaskRef }));
    expect(html).toContain("模型请求回执");
    expect(html).not.toContain(usageTaskRef);
    expect(html).not.toContain("Token 用量合计");
    expect(html).not.toContain("正在读取执行记录");
    expect(renderToStaticMarkup(createElement(TokenUsagePanel, {}))).toBe("");
  });

  it("keeps long token usage histories inside their own scroll region", () => {
    const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
    const samplesRule = css.match(/\.token-usage-samples\s*\{([^}]*)\}/)?.[1] ?? "";

    expect(samplesRule).toContain("max-height: 240px;");
    expect(samplesRule).toContain("overflow-y: auto;");
  });

  it("renders each screenshot at its own step, selecting only the latest screenshot without video", () => {
    const html = renderToStaticMarkup(createElement(BrowserArtifactsPanel, {
      browserArtifacts: {
        available: true,
        operations: [
          { sessionId: "native", operationId: "1", timestamp: timestamp(1), action: "screenshot", screenshotUrl: "/old.png" },
          { sessionId: "native", operationId: "2", timestamp: timestamp(2), action: "screenshot", screenshotUrl: "/latest.png" },
          { sessionId: "native", operationId: "3", timestamp: timestamp(3), action: "click", status: "failed" },
        ],
      },
    }));

    expect(html).not.toContain("browser-timeline");
    expect(html).not.toContain("browser-recording-empty");
    expect(html).not.toContain('target="_blank"');
    expect(html).toContain('src="/latest.png"');
    expect(html).toContain('src="/old.png"');
    const list = html.slice(html.indexOf('class="browser-artifact-list"'));
    expect(list.match(/aria-pressed="(true|false)"/g)).toEqual([
      'aria-pressed="false"', 'aria-pressed="true"', 'aria-pressed="false"',
    ]);
    expect(list.indexOf("/old.png")).toBeLessThan(list.indexOf("/latest.png"));
    for (const index of [1, 2, 3]) expect(list).toContain(timestamp(index));
    expect(list).toContain("click");
    expect(list).toContain("失败");
  });

  it("never uses wall time or a missing video file as a seekable recording", () => {
    const operation = { sessionId: "native", operationId: "1", action: "screenshot" };
    const render = (overrides: { videoTimeMs?: number; videoUrl?: string }) =>
      renderToStaticMarkup(createElement(BrowserArtifactsPanel, {
        browserArtifacts: { available: true, operations: [{ ...operation, ...overrides }] },
      }));
    const missing = render({ videoTimeMs: 1000 });
    expect(missing).not.toContain("browser-timeline");
    expect(missing).not.toContain("<video");
    expect(missing).toContain("截图不可用或已过期");
    const untimed = render({ videoUrl: "/session.webm" });
    expect(untimed).toContain("<video");
    expect(untimed).not.toContain("browser-timeline");
  });

  it("does not expose unavailable artifacts while showing preview status", () => {
    const html = renderToStaticMarkup(createElement(BrowserArtifactsPanel, {
      browserPreviewStatus: "pending",
      browserArtifacts: { available: false, operations: [
        { sessionId: "one", operationId: "1", screenshotUrl: "/private.png", videoUrl: "/private.webm" },
      ] },
    }));
    expect(html).toContain("浏览器预览准备中");
    expect(html).not.toContain("/private");
    expect(html).not.toContain("测试资源");
  });

  it("keeps registered resources visible with no media and never links untrusted or authenticated URLs", () => {
    const html = renderToStaticMarkup(createElement(BrowserArtifactsPanel, {
      browserArtifacts: {
        available: true, operations: [],
        resources: [
          { name: "one", type: "服务", note: "测试完成", status: "cleaned", createdAt: timestamp(1), cleanedAt: timestamp(2) },
          { name: "two", status: "created", url: "https://user:pwd@example.com/demo" },
          { name: "three", status: "created", url: "javascript:alert(1)" },
        ],
      },
    }));
    expect(html).toContain("测试资源 · 3 条");
    expect(html).toContain("2 条未清理");
    expect(html).toContain("服务");
    expect(html).toContain("测试完成");
    expect(html).toContain(timestamp(1));
    expect(html).toContain(timestamp(2));
    expect(html).not.toMatch(/href=|pwd|javascript:|<video|<img/);
  });

  it("keeps the final action reachable when screenshots and timestamps are unavailable", () => {
    const html = renderToStaticMarkup(createElement(BrowserArtifactsPanel, {
      browserArtifacts: {
        available: true,
        operations: [
          { sessionId: "native", operationId: "op-1", action: "open" },
          { sessionId: "native", operationId: "op-2", action: "navigate" },
        ],
      },
    }));
    expect(html).toMatch(/<button [^>]*aria-pressed="true"[^>]*><strong>navigate<\/strong>/);
    expect(html).toContain("op-2");
    expect(html).not.toContain("browser-timeline");
  });

  it("renders browser artifacts by operationId without download links", () => {
    const html = renderToStaticMarkup(createElement(BrowserArtifactsPanel, {
      browserArtifacts: {
        available: true,
        operations: [
          {
            operationId: "op_123_abcd",
            sessionId: "session-1",
            action: "click",
            videoTimeMs: 1500,
            screenshotUrl: "/api/tasks/task-1/browser-artifacts/file?path=sessions/session-1/screenshots/op_123_abcd.png",
            videoUrl: "/api/tasks/task-1/browser-artifacts/file?path=sessions/session-1/videos/session.mp4",
          },
          { operationId: "op_124", sessionId: "session-1", action: "navigate", videoTimeMs: 2000 },
        ],
      },
    }));

    expect(html).toContain("浏览器录制");
    expect(html).toContain("op_123_abcd");
    expect(html).toContain("<img");
    expect(html).toContain("<video");
    expect(html).toContain("browser-timeline");
    expect(html).toContain('style="left:75%"');
    expect(html).toMatch(/<button [^>]*aria-pressed="true"[^>]*><strong>navigate<\/strong>/);
    expect(html).not.toContain("download");
  });
});

function timestamp(index: number): string {
  return new Date(Date.UTC(2026, 4, 27, 0, 0, index)).toISOString();
}
