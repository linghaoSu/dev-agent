import { describe, expect, it } from "vitest";

import {
  DEFAULT_FIX_INSTRUCTION,
  DEFAULT_NO_PLAN_FIX_INSTRUCTION,
  DEFAULT_PLAN_REVISE_FEEDBACK,
  parseSlashCommand,
} from "../packages/shared/src/index.ts";

describe("parseSlashCommand", () => {
  it("parses review options", () => {
    expect(parseSlashCommand("/review --agent codex --scope full --integration")).toEqual({
      kind: "review",
      agent: "codex",
      scope: "full",
      integration: true,
    });
    expect(parseSlashCommand("/review --no-integration")).toEqual({
      kind: "review",
      agent: undefined,
      scope: "diff",
      integration: false,
    });
    expect(() => parseSlashCommand("/review --integration --no-integration")).toThrow(
      "--integration and --no-integration cannot be combined",
    );
    expect(() => parseSlashCommand("/review --scope")).toThrow("--scope must be diff or full");
    expect(() => parseSlashCommand("/review --agent=gpt")).toThrow("--agent must be");
  });

  it("parses a bare /review without a focus", () => {
    expect(parseSlashCommand("/review")).toEqual({ kind: "review", agent: undefined, scope: "diff" });
    expect(parseSlashCommand("/review   ")).not.toHaveProperty("instruction");
  });

  it("takes the text after /review options as the review focus", () => {
    expect(parseSlashCommand("/review 重点看权限校验")).toEqual({
      kind: "review",
      agent: undefined,
      scope: "diff",
      instruction: "重点看权限校验",
    });
    expect(parseSlashCommand("/review --agent=claude --scope=full --integration 验证登录流程  和回调")).toEqual({
      kind: "review",
      agent: "claude",
      scope: "full",
      integration: true,
      instruction: "验证登录流程  和回调",
    });
    // Options only count in the leading area; once the focus starts they are text.
    expect(parseSlashCommand("/review 关注 --scope full 的说明")).toEqual({
      kind: "review",
      agent: undefined,
      scope: "diff",
      instruction: "关注 --scope full 的说明",
    });
    // An unknown flag starts the focus instead of being dropped.
    expect(parseSlashCommand("/review --strict 检查并发")).toMatchObject({ instruction: "--strict 检查并发" });
    // The focus may span lines and keeps its layout.
    expect(parseSlashCommand("/review --scope full\n- 并发写入\n- 错误处理")).toEqual({
      kind: "review",
      agent: undefined,
      scope: "full",
      instruction: "- 并发写入\n- 错误处理",
    });
    expect(parseSlashCommand("/review --no-integration\n\n  检查 SQL")).toMatchObject({ integration: false, instruction: "检查 SQL" });
    // Leading options may span lines, as they could before /review took a focus.
    expect(parseSlashCommand("/review --scope full\n--no-integration")).toEqual({
      kind: "review",
      agent: undefined,
      scope: "full",
      integration: false,
    });
    expect(parseSlashCommand("/review --scope full\n--no-integration\n检查回调")).toMatchObject({
      scope: "full",
      integration: false,
      instruction: "检查回调",
    });
    expect(parseSlashCommand("/review --scope full\n--help")).toEqual({ kind: "help", topic: { command: "review" } });
  });

  it("accepts --agent on every task-creating command and strips it from the body", () => {
    expect(parseSlashCommand("/fix --agent claude 修复登录页")).toEqual({
      kind: "fix",
      instruction: "修复登录页",
      agent: "claude",
    });
    expect(parseSlashCommand("/fix --no-plan --agent=opencode 直接改")).toEqual({
      kind: "fix",
      instruction: "直接改",
      noPlan: true,
      agent: "opencode",
    });
    // Only the first line is scanned: an item mentioning --agent stays intact.
    expect(parseSlashCommand("/batch --agent claude\n- [ ] 加上 --agent 文档\n- [ ] 修 CI")).toMatchObject({
      kind: "batch",
      items: ["加上 --agent 文档", "修 CI"],
      agent: "claude",
    });
    expect(parseSlashCommand("/ci-rebase --agent codex")).toEqual({ kind: "ci-rebase", agent: "codex" });
    expect(parseSlashCommand("/ci-commits")).toEqual({ kind: "ci-commits" });
    expect(parseSlashCommand("/ci-commits --rebase")).toEqual({ kind: "ci-commits", rebase: true });
    expect(parseSlashCommand("/ci-commits --agent claude --no-inherit-context --rebase 按组件和单测拆成两个提交")).toEqual({
      kind: "ci-commits",
      agent: "claude",
      inheritContext: false,
      rebase: true,
      instruction: "按组件和单测拆成两个提交",
    });
    expect(parseSlashCommand("/ci-commits -- --rebase")).toEqual({
      kind: "ci-commits",
      instruction: "--rebase",
    });
    expect(parseSlashCommand("/ci-commits --help")).toEqual({ kind: "help", topic: { command: "ci-commits" } });
    expect(parseSlashCommand("/ask --agent claude 这个函数干嘛的")).toEqual({
      kind: "ask",
      message: "这个函数干嘛的",
      agent: "claude",
    });
    expect(parseSlashCommand("/session open --agent opencode")).toEqual({
      kind: "session",
      action: "open",
      agent: "opencode",
    });
    expect(parseSlashCommand("/fix 改一下")).not.toHaveProperty("agent");
  });

  it("leaves --agent alone once free text has started, and honours -- as an option terminator", () => {
    // Prose that talks ABOUT the flag is not the flag.
    expect(parseSlashCommand("/fix 修正文档里的 --agent claude 示例")).toEqual({
      kind: "fix",
      instruction: "修正文档里的 --agent claude 示例",
    });
    expect(parseSlashCommand("/ask 为什么 --agent claude 没生效")).toEqual({
      kind: "ask",
      message: "为什么 --agent claude 没生效",
    });
    // Leading option area still works in any order with the other flags.
    expect(parseSlashCommand("/fix --no-inherit-context --agent claude --no-plan 直接改")).toMatchObject({
      kind: "fix",
      instruction: "直接改",
      noPlan: true,
      inheritContext: false,
      agent: "claude",
    });
    // `--` ends option parsing for EVERY option pass; what follows is text even
    // if it looks like a flag, and none of it flips a switch.
    expect(parseSlashCommand("/fix -- --agent claude 是要写进文档的字面量")).toEqual({
      kind: "fix",
      instruction: "--agent claude 是要写进文档的字面量",
    });
    expect(parseSlashCommand("/fix -- --no-plan 只是正文")).toEqual({
      kind: "fix",
      instruction: "--no-plan 只是正文",
    });
    expect(parseSlashCommand("/fix --no-plan -- --no-inherit-context 也是正文")).toEqual({
      kind: "fix",
      instruction: "--no-inherit-context 也是正文",
      noPlan: true,
    });
    expect(parseSlashCommand("/batch --agent claude --\n- [ ] --no-plan 保留在条目里")).toMatchObject({
      kind: "batch",
      items: ["--no-plan 保留在条目里"],
      agent: "claude",
    });
    expect(parseSlashCommand("/ci-rebase --agent codex --")).toEqual({ kind: "ci-rebase", agent: "codex" });
    // Past the terminator a flag is just text, and /ci-rebase has no body to put it in.
    expect(() => parseSlashCommand("/ci-rebase -- --no-inherit-context")).toThrow(/accepts only/);
    // /review: past `--` nothing is an option any more; it becomes the review focus.
    expect(parseSlashCommand("/review -- --agent claude")).toEqual({ kind: "review", scope: "diff", agent: undefined, instruction: "--agent claude" });
    expect(parseSlashCommand("/review --scope full -- --scope diff")).toEqual({
      kind: "review",
      scope: "full",
      agent: undefined,
      instruction: "--scope diff",
    });
    expect(parseSlashCommand("/review --scope full --agent claude --")).toEqual({ kind: "review", scope: "full", agent: "claude" });
    // Options BEFORE the terminator still count.
    expect(parseSlashCommand("/ci-rebase --no-inherit-context --")).toEqual({ kind: "ci-rebase", inheritContext: false });
    expect(parseSlashCommand("/ci-rebase --agent claude --no-inherit-context --")).toEqual({
      kind: "ci-rebase",
      inheritContext: false,
      agent: "claude",
    });
    // /ask has no later option pass, so the terminator must not leak into the prompt.
    expect(parseSlashCommand("/ask -- --agent claude 为什么失败")).toEqual({
      kind: "ask",
      message: "--agent claude 为什么失败",
    });
    expect(() => parseSlashCommand("/ask --")).toThrow(/requires a message/);
    expect(parseSlashCommand("/session open --agent claude")).toMatchObject({ action: "open", agent: "claude" });
  });

  it("returns the body byte-for-byte when no --agent is present, and only closes the seam when it is", () => {
    // Double spaces and blank lines are meaningful in code and Markdown.
    expect(parseSlashCommand("/ask 对比 a  b 与 a b\n\n第二段")).toEqual({
      kind: "ask",
      message: "对比 a  b 与 a b\n\n第二段",
    });
    expect(parseSlashCommand("/ask --agent claude 对比 a  b\n\n```\nx  =  1\n```")).toEqual({
      kind: "ask",
      message: "对比 a  b\n\n```\nx  =  1\n```",
      agent: "claude",
    });
    expect(parseSlashCommand("/fix --agent=opencode   保留  双空格")).toEqual({
      kind: "fix",
      instruction: "保留  双空格",
      agent: "opencode",
    });
  });

  it("rejects --agent where it has no effect or names an unknown runner", () => {
    expect(() => parseSlashCommand("/fix --agent gemini x")).toThrow(/--agent must be codex, claude, opencode, or an installed addon ID/);
    expect(() => parseSlashCommand("/review --agent cursor")).toThrow(/--agent must be codex, claude, opencode, or an installed addon ID/);
    expect(() => parseSlashCommand("/fix --agent")).toThrow(/--agent must be/);
    expect(() => parseSlashCommand("/session close --agent claude")).toThrow(/only applies to \/session open/);
    expect(parseSlashCommand("/help --agent claude")).toEqual({
      kind: "help",
      topic: { command: "unknown", query: "--agent claude" },
    });
    // After the action word the flag is prose for /plan (only the leading
    // option area is parsed), so it is neither honoured nor rejected.
    expect(parseSlashCommand("/plan revise --agent claude 改一下")).toMatchObject({
      kind: "plan",
      action: "revise",
      feedback: "--agent claude 改一下",
    });
  });

  it("distinguishes the first read-only AGY Issue plan from existing plan actions", () => {
    expect(parseSlashCommand("/plan --agent addon-agy")).toEqual({ kind: "issue-plan", agent: "addon-agy" });
    expect(parseSlashCommand("/plan --agent=addon-agy 核对  版本\n--agent codex")).toEqual({
      kind: "issue-plan", agent: "addon-agy", instruction: "核对  版本\n--agent codex",
    });
    expect(parseSlashCommand("/plan --agent addon-agy --help")).toEqual({ kind: "help", topic: { command: "plan" } });
    for (const action of ["approve", "revise changes", "status", "--no-plan"]) {
      expect(() => parseSlashCommand("/plan --agent addon-agy " + action)).toThrow(/--agent/);
    }
    expect(parseSlashCommand("/plan")).toEqual({ kind: "plan", action: "status" });
  });

  it("selects Codex before the plan revision action and preserves the feedback", () => {
    expect(parseSlashCommand("/plan --agent codex revise keep  both lines\n--agent claude")).toEqual({
      kind: "plan", action: "revise", agent: "codex", feedback: "keep  both lines\n--agent claude",
    });
    expect(parseSlashCommand("/plan --agent=codex revise --no-inherit-context next")).toEqual({
      kind: "plan", action: "revise", agent: "codex", inheritContext: false, feedback: "next",
    });
    expect(parseSlashCommand("/plan --agent codex revise --help")).toEqual({
      kind: "help", topic: { command: "plan", action: "revise" },
    });
    for (const args of ["--agent codex approve", "--agent codex status", "--agent claude revise"]) {
      expect(() => parseSlashCommand("/plan " + args)).toThrow(/--agent/);
    }
  });

  it("parses batch items from markdown checklists", () => {
    expect(
      parseSlashCommand(`/batch
- [ ] fix empty state
- [x] update auth docs
1. rerun tests`),
    ).toEqual({
      kind: "batch",
      items: ["fix empty state", "update auth docs", "rerun tests"],
      raw: "- [ ] fix empty state\n- [x] update auth docs\n1. rerun tests",
    });
  });

  it("parses issue plan approval commands", () => {
    expect(parseSlashCommand("/plan approve")).toEqual({
      kind: "plan",
      action: "approve",
    });
    expect(parseSlashCommand("/plan status")).toEqual({
      kind: "plan",
      action: "status",
    });
    expect(parseSlashCommand("/plan revise use a smaller rollout")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: "use a smaller rollout",
    });
  });

  it("parses help commands", () => {
    expect(parseSlashCommand("/help")).toEqual({ kind: "help" });
  });

  it.each([
    ["review", { command: "review" }],
    ["fix", { command: "fix" }],
    ["batch", { command: "batch" }],
    ["ci-rebase", { command: "ci-rebase" }],
    ["plan", { command: "plan" }],
    ["session", { command: "session" }],
    ["ask", { command: "ask" }],
    ["clear-context", { command: "clear-context" }],
    ["cancel", { command: "cancel" }],
    ["help", { command: "help" }],
  ])("normalizes /%s --help and /help %s to the same topic", (command, topic) => {
    expect(parseSlashCommand(`/${command} --help`)).toEqual({ kind: "help", topic });
    expect(parseSlashCommand(`/help ${command}`)).toEqual({ kind: "help", topic });
  });

  it.each([
    ["plan", "status"], ["plan", "revise"], ["plan", "approve"],
    ["session", "open"], ["session", "url"], ["session", "close"],
  ])("supports action-level help for /%s %s", (command, action) => {
    const expected = { kind: "help", topic: { command, action } };
    expect(parseSlashCommand(`/${command} ${action} --help`)).toEqual(expected);
    expect(parseSlashCommand(`/help ${command} ${action}`)).toEqual(expected);
  });

  it("ignores the removed legacy /status command", () => {
    expect(parseSlashCommand("/status")).toBeNull();
    expect(parseSlashCommand("/status --help")).toBeNull();
  });

  it("ignores the removed /skill command; skills are managed in the console", () => {
    expect(parseSlashCommand("/skill list")).toBeNull();
    expect(parseSlashCommand("/skill add url=https://g/x/SKILL.md --install-plugin")).toBeNull();
    expect(parseSlashCommand("/skill --help")).toBeNull();
  });

  it("keeps --help literal after free text or the option terminator", () => {
    expect(parseSlashCommand("/plan revise 请在命令文档补充 --help 示例")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: "请在命令文档补充 --help 示例",
    });
    expect(parseSlashCommand("/plan revise --no-inherit-context --help")).toEqual({
      kind: "help",
      topic: { command: "plan", action: "revise" },
    });
    expect(parseSlashCommand("/plan revise -- --help")).toMatchObject({ kind: "plan", action: "revise" });
    expect(parseSlashCommand("/session open --agent claude --help")).toEqual({
      kind: "help",
      topic: { command: "session", action: "open" },
    });
    expect(parseSlashCommand("/fix 修正文档中的 --help 示例")).toMatchObject({
      kind: "fix",
      instruction: "修正文档中的 --help 示例",
    });
    expect(parseSlashCommand("/ask 为什么 --help 无效")).toEqual({
      kind: "ask",
      message: "为什么 --help 无效",
    });
    expect(parseSlashCommand("/fix -- --help")).toMatchObject({ kind: "fix", instruction: "--help" });
    expect(parseSlashCommand("/review 补充 --help 输出的检查")).toMatchObject({
      kind: "review",
      instruction: "补充 --help 输出的检查",
    });
    expect(parseSlashCommand("/review --scope full --help")).toEqual({ kind: "help", topic: { command: "review" } });
    expect(parseSlashCommand("/review --agent claude --no-integration --help")).toEqual({ kind: "help", topic: { command: "review" } });
    expect(parseSlashCommand("/review -- --help")).toMatchObject({ kind: "review", instruction: "--help" });
    expect(parseSlashCommand("/batch\n- [ ] 记录 --help 示例")).toMatchObject({
      kind: "batch",
      items: ["记录 --help 示例"],
    });
  });

  it("normalizes case and whitespace and preserves unknown help queries", () => {
    expect(parseSlashCommand("  /HELP   PLAN   APPROVE  ")).toEqual({
      kind: "help",
      topic: { command: "plan", action: "approve" },
    });
    expect(parseSlashCommand("/help teleport now")).toEqual({
      kind: "help",
      topic: { command: "unknown", query: "teleport now" },
    });
    expect(parseSlashCommand("/FiX --HELP")).toEqual({ kind: "help", topic: { command: "fix" } });
    expect(parseSlashCommand("/help fix extra")).toEqual({
      kind: "help",
      topic: { command: "unknown", query: "fix extra" },
    });
  });

  it("parses ci-rebase commands", () => {
    expect(parseSlashCommand("/ci-rebase")).toEqual({ kind: "ci-rebase" });
    expect(parseSlashCommand("/ci-rebase --no-inherit-context")).toEqual({
      kind: "ci-rebase",
      inheritContext: false,
    });
    expect(() => parseSlashCommand("/ci-rebase please")).toThrow("/ci-rebase accepts only --no-inherit-context");
  });

  it("parses clear-context commands", () => {
    expect(parseSlashCommand("/clear-context")).toEqual({ kind: "clear_context", scope: "all" });
    expect(parseSlashCommand("/clear-context fix")).toEqual({ kind: "clear_context", scope: "fix" });
    expect(() => parseSlashCommand("/clear-context review")).toThrow("/clear-context target must be fix or all");
    expect(() => parseSlashCommand("/clear-context plan")).toThrow("/clear-context target must be fix or all");
  });

  it("uses default feedback for bare plan revisions", () => {
    expect(parseSlashCommand("/plan revise")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: DEFAULT_PLAN_REVISE_FEEDBACK,
    });
    expect(parseSlashCommand("/plan revise --no-inherit-context")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: DEFAULT_PLAN_REVISE_FEEDBACK,
      inheritContext: false,
    });
  });

  it("parses no-inherit-context without polluting plan feedback or fix instructions", () => {
    expect(parseSlashCommand("/plan approve --no-inherit-context")).toEqual({
      kind: "plan", action: "approve", inheritContext: false,
    });
    expect(parseSlashCommand("/plan revise --no-inherit-context use the previous failure as context")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: "use the previous failure as context",
      inheritContext: false,
    });
    expect(parseSlashCommand("/fix --no-inherit-context implement the requested change")).toEqual({
      kind: "fix",
      instruction: "implement the requested change",
      inheritContext: false,
    });
  });

  it("parses no-inherit-context without polluting batch items", () => {
    expect(
      parseSlashCommand(`/batch --no-inherit-context
- [ ] fix empty state
1. rerun tests`),
    ).toEqual({
      kind: "batch",
      items: ["fix empty state", "rerun tests"],
      raw: "- [ ] fix empty state\n1. rerun tests",
      inheritContext: false,
    });
  });

  it("stops honouring --no-inherit-context after a standalone -- line", () => {
    expect(parseSlashCommand("/fix 第一项\n--\n--no-inherit-context\n第二项")).toEqual({
      kind: "fix",
      instruction: "第一项\n--no-inherit-context\n第二项",
    });
    expect(parseSlashCommand("/batch\n- [ ] fix it\n--\n- [ ] --no-inherit-context 保留")).toEqual({
      kind: "batch",
      items: ["fix it", "--no-inherit-context 保留"],
      raw: "- [ ] fix it\n- [ ] --no-inherit-context 保留",
    });
    expect(parseSlashCommand("/plan revise 收紧范围\n--\n--no-inherit-context 是反馈原文")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: "收紧范围\n--no-inherit-context 是反馈原文",
    });
    // Before the terminator the flag still applies.
    expect(parseSlashCommand("/fix --no-inherit-context 第一项\n--\n--no-inherit-context 第二项")).toEqual({
      kind: "fix",
      instruction: "第一项\n--no-inherit-context 第二项",
      inheritContext: false,
    });
  });

  it("honours --no-inherit-context on a later line of a multi-line command", () => {
    expect(parseSlashCommand("/fix 修复第一项\n--no-inherit-context\n继续第二项")).toEqual({
      kind: "fix",
      instruction: "修复第一项\n继续第二项",
      inheritContext: false,
    });
    expect(parseSlashCommand("/batch\n- [ ] fix it\n--no-inherit-context\n- [ ] then this")).toEqual({
      kind: "batch",
      items: ["fix it", "then this"],
      raw: "- [ ] fix it\n- [ ] then this",
      inheritContext: false,
    });
    expect(parseSlashCommand("/plan revise 收紧范围\n--no-inherit-context")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: "收紧范围",
      inheritContext: false,
    });
  });

  it("parses no-plan with no-inherit-context in either fix flag order", () => {
    expect(parseSlashCommand("/fix --no-plan --no-inherit-context implement it")).toEqual({
      kind: "fix",
      instruction: "implement it",
      inheritContext: false,
      noPlan: true,
    });
    expect(parseSlashCommand("/fix --no-inherit-context --no-plan implement it")).toEqual({
      kind: "fix",
      instruction: "implement it",
      inheritContext: false,
      noPlan: true,
    });
  });

  it("treats no-plan as a batch-wide leading flag and preserves item text", () => {
    expect(parseSlashCommand(`/batch --no-plan --no-inherit-context
- [ ] fix it
- [ ] keep --no-plan text`)).toEqual({
      kind: "batch",
      items: ["fix it", "keep --no-plan text"],
      raw: "- [ ] fix it\n- [ ] keep --no-plan text",
      inheritContext: false,
      noPlan: true,
    });
    expect(parseSlashCommand(`/batch --no-inherit-context --no-plan
1. rerun tests`)).toEqual({
      kind: "batch",
      items: ["rerun tests"],
      raw: "1. rerun tests",
      inheritContext: false,
      noPlan: true,
    });
    expect(parseSlashCommand(`/batch
- [ ] --no-plan`)).toEqual({
      kind: "batch",
      items: ["--no-plan"],
      raw: "- [ ] --no-plan",
    });
  });

  it("does not enable no-plan outside the fix or batch leading option area", () => {
    expect(parseSlashCommand("/fix implement it --no-plan")).toEqual({
      kind: "fix",
      instruction: "implement it --no-plan",
    });
    expect(parseSlashCommand("/plan revise --no-plan keep it")).toEqual({
      kind: "plan",
      action: "revise",
      feedback: "--no-plan keep it",
    });
    expect(() => parseSlashCommand("/ci-rebase --no-plan")).toThrow(
      "/ci-rebase accepts only --no-inherit-context",
    );
  });

  it("uses a default instruction for bare fixes", () => {
    expect(DEFAULT_FIX_INSTRUCTION).toContain("制定必要修复计划");
    expect(DEFAULT_FIX_INSTRUCTION).not.toContain("执行必要修复");
    expect(parseSlashCommand("/fix")).toEqual({
      kind: "fix",
      instruction: DEFAULT_FIX_INSTRUCTION,
    });
    expect(parseSlashCommand("/fix --no-inherit-context")).toEqual({
      kind: "fix",
      instruction: DEFAULT_FIX_INSTRUCTION,
      inheritContext: false,
    });
    expect(DEFAULT_NO_PLAN_FIX_INSTRUCTION).toContain("直接实施必要修复");
    expect(DEFAULT_NO_PLAN_FIX_INSTRUCTION).not.toContain("制定必要修复计划");
    expect(parseSlashCommand("/fix --no-plan")).toEqual({
      kind: "fix",
      instruction: DEFAULT_NO_PLAN_FIX_INSTRUCTION,
      noPlan: true,
    });
    expect(parseSlashCommand("/fix --no-plan --no-inherit-context")).toEqual({
      kind: "fix",
      instruction: DEFAULT_NO_PLAN_FIX_INSTRUCTION,
      inheritContext: false,
      noPlan: true,
    });
    expect(parseSlashCommand("/fix --no-inherit-context --no-plan")).toEqual({
      kind: "fix",
      instruction: DEFAULT_NO_PLAN_FIX_INSTRUCTION,
      inheritContext: false,
      noPlan: true,
    });
  });
});
