import { isCodingAgentAddon } from "./types.ts";
import type { AgentName, ReviewScope, SlashCommand, SlashHelpTopic } from "./types.ts";

const AGENTS = new Set<AgentName>(["codex", "claude", "opencode"]);
const SCOPES = new Set<ReviewScope>(["diff", "full"]);

export const DEFAULT_FIX_INSTRUCTION = "未提供具体修复指令，请基于当前 MR diff、有效评论和失败上下文制定必要修复计划。";
export const DEFAULT_NO_PLAN_FIX_INSTRUCTION = "未提供具体修复指令，请基于当前 MR diff、有效评论和失败上下文直接实施必要修复。";
export const DEFAULT_PLAN_REVISE_FEEDBACK = "未提供具体反馈，请基于当前上下文重新制定或修订计划。";

export function parseSlashCommand(input: string): SlashCommand | null {
  const body = input.trim();
  if (!body.startsWith("/")) {
    return null;
  }

  const [head = "", ...restParts] = body.split(/\s+/);
  const command = head.slice(1).toLowerCase();
  const rawRest = body.slice(head.length).trim();

  if (command === "help") {
    return parseHelpCommand(restParts);
  }

  const plan = command === "plan" ? stripAgentFlag(rawRest) : undefined;
  const helpTopic = helpTopicFromCommand(command, plan?.rest ?? rawRest);
  if (helpTopic) {
    return { kind: "help", topic: helpTopic };
  }

  if (plan) return parsePlan(plan.rest, plan.agent);

  if (command === "review") {
    return parseReview(rawRest);
  }

  // `--agent` is accepted anywhere on the first line of every task-creating
  // command; it is stripped before the command-specific parser sees the rest.
  const agentFlag = stripAgentFlag(rawRest, { leadingWords: command === "session" ? 1 : 0 });
  const rest = agentFlag.rest;
  const agentField = agentFlag.agent ? { agent: agentFlag.agent } : {};

  if (command === "fix") {
    const flags = parseFixFlags(rest);
    return {
      kind: "fix",
      instruction: flags.rest || (flags.noPlan ? DEFAULT_NO_PLAN_FIX_INSTRUCTION : DEFAULT_FIX_INSTRUCTION),
      ...inheritContextField(flags.inheritContext),
      ...(flags.noPlan ? { noPlan: true as const } : {}),
      ...agentField,
    };
  }

  if (command === "batch") {
    const flags = parseFixFlags(rest);
    const items = parseBatchItems(flags.rest);
    if (items.length === 0) {
      throw new Error("/batch requires at least one checklist or numbered item");
    }
    return {
      kind: "batch",
      items,
      raw: flags.rest,
      ...inheritContextField(flags.inheritContext),
      ...(flags.noPlan ? { noPlan: true as const } : {}),
      ...agentField,
    };
  }

  if (command === "ci-rebase") {
    // Options before `--` are honoured; after it nothing is an option any more,
    // and /ci-rebase takes no body, so anything left there is an unsupported
    // argument rather than a flag.
    const [options, afterTerminator] = splitAtTerminator(rest);
    const parsed = stripNoInheritContextFlag(options);
    if (parsed.rest || afterTerminator) {
      throw new Error("/ci-rebase accepts only --no-inherit-context and --agent");
    }
    return {
      kind: "ci-rebase",
      ...inheritContextField(parsed.inheritContext),
      ...agentField,
    };
  }

  if (command === "ci-commits") {
    const [options, afterTerminator] = splitAtTerminator(rest);
    const parsed = stripNoInheritContextFlag(options);
    const rebaseParsed = stripFlag(parsed.rest, "--rebase");
    const instruction = [rebaseParsed.rest, afterTerminator].filter(Boolean).join(" ").trim();
    return {
      kind: "ci-commits",
      ...(instruction ? { instruction } : {}),
      ...(rebaseParsed.present ? { rebase: true as const } : {}),
      ...inheritContextField(parsed.inheritContext),
      ...agentField,
    };
  }

  if (command === "session") {
    const action = (withoutTerminator(rest).split(/\s+/)[0] || "url").toLowerCase();
    if (action !== "open" && action !== "close" && action !== "url") {
      throw new Error("/session action must be open, close, or url");
    }
    if (agentFlag.agent && action !== "open") {
      throw new Error("--agent only applies to /session open");
    }
    return { kind: "session", action, ...agentField };
  }

  if (command === "ask") {
    const message = withoutTerminator(rest);
    if (!message) {
      throw new Error("/ask requires a message");
    }
    return { kind: "ask", message, ...agentField };
  }

  if (agentFlag.agent) {
    throw new Error(`/${command} does not accept --agent`);
  }

  if (command === "cancel") {
    return { kind: "cancel" };
  }

  if (command === "clear-context") {
    return parseClearContext(restParts);
  }

  return null;
}

const SIMPLE_HELP_COMMANDS: ReadonlySet<string> = new Set([
  "review",
  "fix",
  "batch",
  "ci-rebase",
  "ci-commits",
  "ask",
  "clear-context",
  "cancel",
  "help",
]);

const HELP_ACTIONS = {
  plan: new Set(["status", "revise", "approve"]),
  session: new Set(["open", "url", "close"]),
} as const;

function parseHelpCommand(parts: string[]): SlashCommand {
  if (parts.length === 0) return { kind: "help" };
  if (parts.length === 1 && parts[0]?.toLowerCase() === "--help") {
    return { kind: "help", topic: { command: "help" } };
  }
  const command = parts[0]!.replace(/^\//, "").toLowerCase();
  const action = parts[1]?.toLowerCase();
  if (parts.length > 2) {
    return { kind: "help", topic: { command: "unknown", query: parts.join(" ") } };
  }
  return { kind: "help", topic: normalizeHelpTopic(command, action, parts.join(" ")) };
}

function helpTopicFromCommand(command: string, rest: string): SlashHelpTopic | undefined {
  if (!isKnownHelpCommand(command)) return undefined;
  const firstLine = rest.split(/\r?\n/, 1)[0] ?? "";
  const tokens: string[] = firstLine.match(/\S+/g) ?? [];
  const terminator = tokens.indexOf("--");
  const optionTokens = terminator < 0 ? tokens : tokens.slice(0, terminator);

  if (command === "plan" || command === "session") {
    const action = optionTokens[0]?.toLowerCase();
    if (action === "--help") return normalizeHelpTopic(command);
    const query = [command, action].filter(Boolean).join(" ");
    const hasLiteralOperand = command === "plan" && action === "revise";
    if (!hasLiteralOperand) {
      // Name-only operands must still honour a trailing --help instead of
      // running the action.
      return optionTokens.slice(1).some(isHelpFlag) ? normalizeHelpTopic(command, action, query) : undefined;
    }
    // Revise feedback is literal: --help only counts in the flag run directly
    // after the action word.
    for (let index = 1; index < optionTokens.length; index += 1) {
      const token = optionTokens[index]!;
      if (isHelpFlag(token)) return normalizeHelpTopic(command, action, query);
      if (!token.startsWith("--")) break;
      if (token === "--agent") index += 1;
    }
    return undefined;
  }

  if (command === "review") {
    // Like the free-text commands below, --help only counts in the leading
    // option area; once the review focus starts it is literal text. The
    // option area may span lines, so scan the whole body like parseReview.
    const reviewTokens: string[] = rest.match(/\S+/g) ?? [];
    for (let index = 0; index < reviewTokens.length; index += 1) {
      const token = reviewTokens[index]!;
      if (token === "--") break;
      if (isHelpFlag(token)) return normalizeHelpTopic(command);
      if (token === "--agent" || token === "--scope") {
        index += 1;
        continue;
      }
      if (!REVIEW_FLAG_PATTERN.test(token)) break;
    }
    return undefined;
  }

  if (command === "ci-rebase" || command === "cancel" || command === "clear-context") {
    return optionTokens.some(isHelpFlag) ? normalizeHelpTopic(command) : undefined;
  }

  // Free-text commands only treat --help as an option while it is still in
  // the leading option area. Once prose starts it remains literal content.
  let index = 0;
  while (index < optionTokens.length) {
    const token = optionTokens[index]!;
    if (isHelpFlag(token)) return normalizeHelpTopic(command);
    if (token === "--agent") {
      index += 2;
      continue;
    }
    if (token.startsWith("--agent=") || token === "--no-plan" || token === "--no-inherit-context") {
      index += 1;
      continue;
    }
    break;
  }
  return undefined;
}

function isKnownHelpCommand(command: string): boolean {
  return SIMPLE_HELP_COMMANDS.has(command) || Object.hasOwn(HELP_ACTIONS, command);
}

function normalizeHelpTopic(command: string, action?: string, query = command): SlashHelpTopic {
  if (SIMPLE_HELP_COMMANDS.has(command)) {
    if (action) return { command: "unknown", query };
    return { command: command as Extract<SlashHelpTopic, { action?: never }>["command"] };
  }
  if (command === "plan" || command === "session") {
    const actions = HELP_ACTIONS[command];
    if (!action) return { command };
    if (actions.has(action as never)) return { command, action } as SlashHelpTopic;
  }
  return { command: "unknown", query };
}

function isHelpFlag(token: string): boolean {
  return token.toLowerCase() === "--help";
}

function parsePlan(rest: string, agent?: AgentName): SlashCommand {
  if (agent === "addon-agy") {
    const focus = rest.trim();
    if (/^(?:approve|revise|status)(?:\s|$)|^--\S/i.test(focus)) {
      throw new Error("/plan --agent addon-agy only creates a first Issue plan");
    }
    const instruction = withoutTerminator(focus).trim();
    return { kind: "issue-plan", agent, ...(instruction ? { instruction } : {}) };
  }
  const action = (rest.trim().split(/\s+/, 1)[0] || "status").toLowerCase();
  if (agent && (agent !== "codex" || action !== "revise")) {
    throw new Error("/plan accepts --agent codex only before revise");
  }
  if (action === "approve") {
    const { inheritContext } = stripNoInheritContextFlag(rest.slice(action.length).trim());
    return { kind: "plan", action, ...inheritContextField(inheritContext) };
  }
  if (action === "status") return { kind: "plan", action };
  if (action === "revise") {
    const parsed = stripNoInheritContextFlag(rest.trimStart().slice(action.length).trim());
    return {
      kind: "plan",
      action,
      ...(agent === "codex" ? { agent } : {}),
      feedback: parsed.rest || DEFAULT_PLAN_REVISE_FEEDBACK,
      ...inheritContextField(parsed.inheritContext),
    };
  }
  throw new Error("/plan action must be approve, status, or revise");
}

function parseAgentValue(value: string | undefined): AgentName {
  if (!value || (!AGENTS.has(value as AgentName) && !isCodingAgentAddon(value))) {
    throw new Error("--agent must be codex, claude, opencode, or an installed addon ID");
  }
  return value as AgentName;
}

/**
 * Removes `--agent <name>` / `--agent=<name>` from the LEADING option area of a
 * command body: the run of `--flag` tokens before the first free-text word
 * (interleaved with `--no-plan` / `--no-inherit-context` in any order). A
 * literal `--` ends the option area. Scanning stops at the first non-option
 * word so prose such as `/fix 修正文档里的 --agent claude 示例` is neither
 * rewritten nor re-routed; only the first line is considered so `/batch`
 * items stay intact.
 *
 * `/session <action>` is special: the action word comes first and options
 * follow it, so one leading bare word is tolerated for that command.
 */
function stripAgentFlag(
  rest: string,
  options: { leadingWords?: number } = {},
): { rest: string; agent?: AgentName; terminated: boolean } {
  // Work on the first line by character offsets so the body is returned
  // byte-for-byte: re-tokenising would collapse `a  b` and drop blank lines
  // that a Markdown or code question depends on.
  const lineEnd = rest.search(/\r?\n/);
  const firstLine = lineEnd < 0 ? rest : rest.slice(0, lineEnd);
  const tail = lineEnd < 0 ? "" : rest.slice(lineEnd);
  const tokenPattern = /\S+/g;
  let agent: AgentName | undefined;
  let terminated = false;
  let skipped = 0;
  const cut: Array<[number, number]> = [];
  for (let match = tokenPattern.exec(firstLine); match; match = tokenPattern.exec(firstLine)) {
    const part = match[0];
    const start = match.index;
    if (skipped < (options.leadingWords ?? 0) && !part.startsWith("--")) {
      skipped += 1;
      continue;
    }
    if (part === "--") {
      // Keep the terminator in place: the fix/batch option pass downstream must
      // stop at it too. parseFixFlags removes it once every pass has run;
      // commands with no further option pass use `withoutTerminator`.
      terminated = true;
      break;
    }
    if (!part.startsWith("--")) break;
    if (part === "--agent") {
      const value = tokenPattern.exec(firstLine);
      agent = parseAgentValue(value?.[0]);
      cut.push([start, value ? tokenPattern.lastIndex : firstLine.length]);
      continue;
    }
    if (part.startsWith("--agent=")) {
      agent = parseAgentValue(part.slice("--agent=".length));
      cut.push([start, tokenPattern.lastIndex]);
      continue;
    }
  }
  if (cut.length === 0) {
    return { rest, terminated };
  }
  // Remove each `--agent …` span together with the whitespace that followed
  // it, so the neighbours close up with their original spacing intact.
  let cleaned = "";
  let from = 0;
  for (const [a, b] of cut) {
    cleaned += firstLine.slice(from, a);
    from = b;
    while (from < firstLine.length && /\s/.test(firstLine[from]!)) from += 1;
  }
  cleaned += firstLine.slice(from);
  cleaned = cleaned.replace(/^\s+/, "").replace(/\s+$/, "");
  return { rest: cleaned + tail, terminated, ...(agent ? { agent } : {}) };
}

/** Splits a first line at a standalone `--`: [option area, text after it]. */
function splitAtTerminator(rest: string): [string, string] {
  const [firstLine = "", ...remainingLines] = rest.split(/\r?\n/);
  const parts = firstLine.trim().split(/\s+/).filter(Boolean);
  const at = parts.indexOf("--");
  if (at < 0) return [rest, ""];
  return [parts.slice(0, at).join(" "), [parts.slice(at + 1).join(" "), ...remainingLines].filter(Boolean).join("\n")];
}

/** Drops a leading `--` left in place by stripAgentFlag. */
function withoutTerminator(rest: string): string {
  return rest === "--" ? "" : rest.startsWith("-- ") ? rest.slice(3) : rest.startsWith("--\n") ? rest.slice(3) : rest;
}

const REVIEW_FLAG_PATTERN = /^--(?:agent=\S*|scope=\S*|integration|no-integration)$/;

/**
 * `/review [options] [focus]`: the leading option area holds `--agent`,
 * `--scope` and `--integration` / `--no-integration`; the first other word
 * (or whatever follows a standalone `--`) starts the review focus, which runs
 * to the end of the note. A bare `/review` has no focus.
 */
function parseReview(rest: string): SlashCommand {
  let agent: AgentName | undefined;
  let scope: ReviewScope = "diff";
  let integration: boolean | undefined;

  const setIntegration = (value: boolean) => {
    if (integration === !value) {
      throw new Error("--integration and --no-integration cannot be combined");
    }
    integration = value;
  };
  const setScope = (value: string | undefined) => {
    if (!value || !SCOPES.has(value as ReviewScope)) {
      throw new Error("--scope must be diff or full");
    }
    scope = value as ReviewScope;
  };

  // Consume the option area by offset so the focus keeps its exact spacing.
  // Options may span lines (`/review --scope full` then `--no-integration`
  // on the next line), as they always could before /review took a focus.
  const tokenPattern = /\S+/g;
  let bodyStart = rest.length;
  for (let match = tokenPattern.exec(rest); match; match = tokenPattern.exec(rest)) {
    const part = match[0];
    if (part === "--") {
      bodyStart = tokenPattern.lastIndex;
      break;
    }
    if (part === "--integration" || part === "--no-integration") {
      setIntegration(part === "--integration");
      continue;
    }
    if (part === "--agent") {
      agent = parseAgentValue(tokenPattern.exec(rest)?.[0]);
      continue;
    }
    if (part.startsWith("--agent=")) {
      agent = parseAgentValue(part.slice("--agent=".length));
      continue;
    }
    if (part === "--scope") {
      setScope(tokenPattern.exec(rest)?.[0]);
      continue;
    }
    if (part.startsWith("--scope=")) {
      setScope(part.slice("--scope=".length));
      continue;
    }
    bodyStart = match.index;
    break;
  }
  const instruction = rest.slice(bodyStart).trim();

  return {
    kind: "review",
    agent,
    scope,
    ...(integration !== undefined ? { integration } : {}),
    ...(instruction ? { instruction } : {}),
  };
}

function parseClearContext(parts: string[]): SlashCommand {
  const scope = (parts[0] ?? "all").toLowerCase();
  if (scope !== "all" && scope !== "fix") {
    throw new Error("/clear-context target must be fix or all");
  }
  if (parts.length > 1) {
    throw new Error("/clear-context accepts at most one target");
  }
  return { kind: "clear_context", scope };
}

function parseBatchItems(rest: string): string[] {
  return rest
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => line.replace(/^[-*]\s+\[[ xX]\]\s+/, ""))
    .map((line) => line.replace(/^\d+[.)]\s+/, ""))
    .filter(Boolean);
}

/**
 * Leading option area of /fix and /batch: `--no-plan` and `--no-inherit-context`
 * in any order, optionally closed by a literal `--`. When the terminator is
 * present the rest of the first line is body text — `/fix -- --no-plan 只是正文`
 * keeps `--no-plan` in the instruction and does not skip the plan. Without a
 * terminator `--no-inherit-context` is still honoured anywhere in the body
 * (long-standing behaviour, see stripNoInheritContextFlag).
 */
function parseFixFlags(rest: string): { rest: string; noPlan: boolean; inheritContext: boolean } {
  // Consume the leading option area by offset so the body after it keeps its
  // exact spacing (see stripAgentFlag).
  const lineEnd = rest.search(/\r?\n/);
  const firstLine = lineEnd < 0 ? rest : rest.slice(0, lineEnd);
  const tail = lineEnd < 0 ? "" : rest.slice(lineEnd);
  const tokenPattern = /\S+/g;
  let noPlan = false;
  let noInherit = false;
  let bodyStart = 0;
  let terminated = false;
  for (let match = tokenPattern.exec(firstLine); match; match = tokenPattern.exec(firstLine)) {
    const part = match[0];
    if (part === "--no-plan" || part === "--no-inherit-context") {
      noPlan ||= part === "--no-plan";
      noInherit ||= part === "--no-inherit-context";
      bodyStart = tokenPattern.lastIndex;
      continue;
    }
    if (part === "--") {
      terminated = true;
      bodyStart = tokenPattern.lastIndex;
    }
    break;
  }
  const firstLineBody = firstLine.slice(bodyStart).replace(/^\s+/, "");
  const body = (firstLineBody + tail).replace(/^\r?\n/, "").trim();
  if (terminated) {
    return { rest: body, noPlan, inheritContext: !noInherit };
  }
  const trailing = stripNoInheritContextFlag(body);
  return { rest: trailing.rest, noPlan, inheritContext: !noInherit && trailing.inheritContext };
}

function stripFlag(rest: string, flagName: string): { rest: string; present: boolean } {
  const escaped = flagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = rest.split(/\r?\n/);
  const terminatorAt = lines.findIndex((line) => line.trim() === "--");
  const optionLines = terminatorAt < 0 ? lines : lines.slice(0, terminatorAt);
  const bodyLines = terminatorAt < 0 ? [] : lines.slice(terminatorAt + 1);
  const flag = new RegExp(`(^|[ \\t])${escaped}(?=$|[ \\t])`);
  const hasFlag = optionLines.some((line) => flag.test(line));
  if (!hasFlag && terminatorAt < 0) {
    return { rest, present: false };
  }
  const replaceFlag = new RegExp(`(^|[ \\t])${escaped}(?=$|[ \\t])[ \\t]*`, "g");
  const cleanedOptionLines = optionLines.flatMap((line) => {
    if (!flag.test(line)) return [line];
    const stripped = line.replace(replaceFlag, "$1").replace(/[ \t]+$/, "");
    return stripped.trim() ? [stripped] : [];
  });
  return { rest: [...cleanedOptionLines, ...bodyLines].join("\n").trim(), present: hasFlag };
}

function stripNoInheritContextFlag(rest: string): { rest: string; inheritContext: boolean } {
  const result = stripFlag(rest, "--no-inherit-context");
  return { rest: result.rest, inheritContext: !result.present };
}

function inheritContextField(inheritContext: boolean): { inheritContext?: false } {
  return inheritContext ? {} : { inheritContext: false };
}

