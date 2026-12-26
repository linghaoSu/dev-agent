/**
 * Derives what a shell command was FOR from the command line itself.
 *
 * Codex's `command_execution` item carries only `command`, `aggregated_output`
 * and `exit_code` — there is no semantic field to read (verified against 1937
 * live frames). But a transcript row reading "执行命令" over and over tells an
 * operator nothing: the useful question is "what was the agent doing here?",
 * and the answer is recoverable from the command, because an agent's commands
 * are drawn from a small, highly repetitive vocabulary. Across 725 sampled
 * live invocations, ten programs cover ~85%: rg, sed, git, codegraph, glab,
 * pnpm, ls, find, cat, nl.
 *
 * Two deliberate limits:
 *
 * - This is a LABEL, not an interpreter. It never claims more than the command
 *   line literally shows, and falls back to the generic label rather than
 *   guessing, because a confidently wrong summary is worse than none.
 * - Agent commands are usually `a && b && c` chains wrapped in `bash -lc` and
 *   an `rtk` sandbox prefix. The chain is classified by its FIRST real
 *   segment, which is what the agent was actually after — later segments are
 *   overwhelmingly `head`/`tail`/`jq` shaping of that same result.
 */

export interface CommandIntent {
  /** Short verb phrase describing the action, e.g. "搜索代码". */
  label: string;
  /** The object of the action — a path, pattern, or ref. May be absent. */
  detail?: string;
  /** Coarse grouping, used by the UI to pick an icon. */
  kind: CommandIntentKind;
}

export type CommandIntentKind =
  | "search"
  | "read"
  | "edit"
  | "vcs"
  | "build"
  | "test"
  | "network"
  | "browser"
  | "inspect"
  | "shell";

/**
 * Strips the wrappers the runner adds so classification sees the command the
 * agent actually wrote: `/bin/bash -lc '<cmd>'` and the `rtk [proxy] <cmd>`
 * sandbox shim, which is re-applied to every segment of a chain.
 */
export function unwrapCommand(command: string): string {
  let value = command.trim();

  const bashMatch = /^(?:\/[\w./-]*\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s+/.exec(value);
  if (bashMatch) {
    value = value.slice(bashMatch[0].length).trim();
    const quote = value[0];
    if (quote === "'" || quote === "\"") {
      const end = value.lastIndexOf(quote);
      if (end > 0) {
        value = value.slice(1, end);
      }
    }
  }

  return value.trim();
}

function stripSandbox(segment: string): string {
  return segment.replace(/^rtk\s+(?:proxy\s+)?/, "").trim();
}

/**
 * First meaningful segment of a `&&` / `;` / `|` chain.
 *
 * Environment assignments (`SESSION_ID=... cmd`) and shell builtins that only
 * set up the real work (`cd`, `set`, `export`) are stepped over — they are
 * never what the step was about.
 */
function primarySegment(command: string): string {
  const segments = command
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");

  for (const segment of segments) {
    // Prefixes come off BEFORE the sandbox shim, because `then rtk rg …` wears
    // both and stripping `rtk` first would leave the `then` in front of it.
    const bare = stripSandbox(
      segment
        // `if …; then <cmd>` and `for …; do <cmd>` are split on the `;` above,
        // so the real work arrives with a bare `then`/`do` prefix. The setup
        // half is dropped by the builtin list below.
        .replace(/^(?:then|do|else)\s+/, "")
        // `VAR=value cmd` and `var=$(cmd)` — the assignment is scaffolding;
        // when the value is a command substitution, THAT is the step.
        .replace(/^(?:\w+=\$\((.*)\)|(?:\w+=\S*\s+)+)/, "$1")
        .trim(),
    );
    if (bare === "") {
      continue;
    }
    const program = bare.split(/\s+/)[0] ?? "";
    if (["cd", "set", "export", "true", "if", "for", "while", "then", "do", "echo", "test", "["].includes(program)) {
      continue;
    }
    return bare;
  }
  return stripSandbox(segments[0] ?? command);
}

/** Tokenises a segment, keeping quoted runs together so a pattern stays one token. */
function tokenize(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

function unquote(token: string): string {
  const quote = token[0];
  if ((quote === "'" || quote === "\"") && token.endsWith(quote) && token.length > 1) {
    return token.slice(1, -1);
  }
  return token;
}

/** First token that is not a flag and not the flag's own value. */
function firstOperand(tokens: string[], skip = 0): string | undefined {
  let skipped = 0;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith("-")) {
      continue;
    }
    if (skipped < skip) {
      skipped += 1;
      continue;
    }
    return unquote(token);
  }
  return undefined;
}

/** A path shown to a human: the last two segments are enough to recognise it. */
function shortPath(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const parts = value.split("/").filter(Boolean);
  return parts.length <= 2 ? value : parts.slice(-2).join("/");
}

const GIT_INTENTS: Record<string, { label: string; kind: CommandIntentKind }> = {
  diff: { label: "查看差异", kind: "vcs" },
  show: { label: "查看提交", kind: "vcs" },
  log: { label: "查看提交历史", kind: "vcs" },
  status: { label: "查看工作区状态", kind: "vcs" },
  add: { label: "暂存改动", kind: "edit" },
  commit: { label: "提交改动", kind: "edit" },
  push: { label: "推送分支", kind: "vcs" },
  checkout: { label: "切换分支", kind: "vcs" },
  switch: { label: "切换分支", kind: "vcs" },
  restore: { label: "还原文件", kind: "edit" },
  apply: { label: "应用补丁", kind: "edit" },
  rebase: { label: "变基", kind: "vcs" },
  merge: { label: "合并分支", kind: "vcs" },
  fetch: { label: "拉取远端", kind: "vcs" },
  blame: { label: "追溯改动", kind: "vcs" },
};

/**
 * Reads a line range out of `sed -n '120,240p'`, which is how an agent reads
 * part of a file. Knowing WHICH lines were read is often the point.
 */
function sedRange(tokens: string[]): string | undefined {
  for (const token of tokens) {
    const match = /^['"]?(\d+),(\d+)p['"]?$/.exec(token);
    if (match) {
      return `${match[1]}–${match[2]} 行`;
    }
  }
  return undefined;
}

const PACKAGE_RUNNERS = new Set(["pnpm", "npm", "yarn", "npx", "bun"]);

function packageScriptIntent(tokens: string[]): CommandIntent {
  // Skip the runner's own flags and pass-throughs to find the script name.
  const words = tokens
    .slice(1)
    .filter((token) => !token.startsWith("-"))
    .map(unquote)
    .filter((token) => !["run", "exec", "--filter", "-r"].includes(token));
  const script = words.find((word) => word !== "") ?? "";

  if (/^(test|vitest|jest)/.test(script)) {
    const target = words.find((word) => word.includes("test") && word.includes("/"));
    return { label: "运行测试", detail: shortPath(target), kind: "test" };
  }
  if (/^(typecheck|tsc|lint)/.test(script)) {
    return { label: script.startsWith("lint") ? "运行 Lint" : "类型检查", kind: "test" };
  }
  if (script === "install" || script === "i" || script === "ci") {
    return { label: "安装依赖", kind: "build" };
  }
  if (script === "build") {
    return { label: "构建", kind: "build" };
  }
  return { label: script ? `运行 ${script}` : "运行脚本", kind: "build" };
}

/**
 * Classifies one command. Returns `undefined` when nothing more specific than
 * "ran a command" can be said, so the caller keeps its generic label rather
 * than showing a guess.
 */
export function describeCommand(command: string): CommandIntent | undefined {
  const segment = primarySegment(unwrapCommand(command));
  const tokens = tokenize(segment);
  if (tokens.length === 0) {
    return undefined;
  }

  // A path-qualified program (`/usr/bin/git`) is the same tool as its basename.
  const program = (unquote(tokens[0]!).split("/").pop() ?? "").toLowerCase();

  switch (program) {
    case "rg":
    case "grep":
    case "ag": {
      // `rg --files` enumerates rather than searches; the distinction matters
      // because one answers "where is it" and the other "what exists here".
      if (tokens.includes("--files")) {
        return { label: "枚举文件", detail: shortPath(firstOperand(tokens)), kind: "search" };
      }
      const pattern = patternOperand(tokens);
      return { label: "搜索代码", detail: pattern, kind: "search" };
    }

    case "find":
    case "fd":
      return { label: "查找文件", detail: shortPath(firstOperand(tokens)), kind: "search" };

    case "ls":
      return { label: "列目录", detail: shortPath(firstOperand(tokens)), kind: "inspect" };

    case "sed": {
      const range = sedRange(tokens);
      const file = shortPath(tokens.map(unquote).find((token) => token.includes("/") || /\.\w+$/.test(token)));
      // `sed -n '<range>p'` reads; `sed -i` rewrites. Same program, opposite
      // meaning — never collapse them.
      if (tokens.some((token) => token === "-i" || token.startsWith("-i."))) {
        return { label: "改写文件", detail: file, kind: "edit" };
      }
      return {
        label: "读取文件",
        detail: [file, range].filter(Boolean).join(" · ") || undefined,
        kind: "read",
      };
    }

    case "cat":
    case "nl":
    case "head":
    case "tail":
    case "less":
      return { label: "读取文件", detail: shortPath(firstOperand(tokens)), kind: "read" };

    case "git": {
      const sub = (unquote(tokens[1] ?? "")).toLowerCase();
      const intent = GIT_INTENTS[sub];
      if (!intent) {
        return { label: sub ? `git ${sub}` : "Git 操作", kind: "vcs" };
      }
      return { label: intent.label, kind: intent.kind };
    }

    case "codegraph": {
      const query = tokens.slice(2).map(unquote).join(" ").trim();
      return {
        label: "检索代码图",
        detail: query ? truncate(query, 60) : undefined,
        kind: "search",
      };
    }

    case "glab":
    case "gh": {
      const sub = (unquote(tokens[1] ?? "")).toLowerCase();
      if (sub === "api") {
        const path = tokens.map(unquote).find((token) => /^(projects|groups|users)\//.test(token));
        return { label: "调用 GitLab API", detail: path ? truncate(path, 48) : undefined, kind: "network" };
      }
      return { label: sub ? `GitLab ${sub}` : "GitLab 操作", kind: "network" };
    }

    case "curl":
    case "wget": {
      const url = tokens.map(unquote).find((token) => /^https?:\/\//.test(token));
      return { label: "发起请求", detail: url ? truncate(url, 56) : undefined, kind: "network" };
    }

    case "ci-agent-playwright":
      return { label: "浏览器操作", detail: unquote(tokens[1] ?? "") || undefined, kind: "browser" };

    case "ps":
    case "env":
    case "which":
    case "df":
    case "du":
    case "date":
      return { label: "检查环境", detail: program, kind: "inspect" };

    case "wc":
    case "stat":
    case "file":
      return { label: "检查文件", detail: shortPath(firstOperand(tokens)), kind: "inspect" };

    case "jq":
      return { label: "解析 JSON", kind: "inspect" };

    case "diff":
      return { label: "比对文件", kind: "read" };

    case "mkdir":
    case "cp":
    case "mv":
    case "rm":
    case "touch":
    case "tee":
    case "mktemp":
      return { label: "修改文件", detail: shortPath(firstOperand(tokens)), kind: "edit" };

    case "apply_patch":
    case "patch":
      return { label: "应用补丁", kind: "edit" };

    default:
      break;
  }

  if (PACKAGE_RUNNERS.has(program)) {
    return packageScriptIntent(tokens);
  }

  return undefined;
}

/**
 * The search pattern, which is the whole point of a search row. It is the
 * first non-flag token, except that `-e <pattern>` names it explicitly.
 */
function patternOperand(tokens: string[]): string | undefined {
  const explicit = tokens.indexOf("-e");
  if (explicit >= 0 && tokens[explicit + 1]) {
    return truncate(unquote(tokens[explicit + 1]!), 52);
  }
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith("-")) {
      // Flags that consume the following token must not have it read as the
      // pattern.
      if (["-g", "-t", "-m", "--max-count", "-A", "-B", "-C"].includes(token)) {
        index += 1;
      }
      continue;
    }
    return truncate(unquote(token), 52);
  }
  return undefined;
}

function truncate(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1)}…`;
}
