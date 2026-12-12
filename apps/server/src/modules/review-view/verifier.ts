import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import type { DocEvidence, FindingEvidence, GraphEvidence, HistoryEvidence, SourceEvidence, TicketEvidence } from "@ci-agent/shared";

import type { EvidenceCheck, ReviewViewVerifier } from "./normalize.ts";
import { createRunEvidenceChecker, type RunEvidenceSources } from "./run-evidence.ts";
import { codeIndexNamesOf, type CodeIndex } from "../../services/code-index/code-index.ts";

/**
 * The real §4.1 evidence verifier: read-only git commands in the lifecycle
 * workspace, all against `headSha`, plus the review result and the GitLab
 * context snapshot for the two kinds git cannot answer (finding, ticket).
 *
 * The 20 s total budget is enforced by `normalizeReviewView`, which aborts
 * the shared signal; every git command here is bound to that signal, so a
 * timed-out view does not leave git processes behind.
 */

const execFileAsync = promisify(execFileCallback);

/** The GitLab side of ticket verification, gathered by the task before validation. */
export interface ReviewViewTicketContext {
  /** `GET /projects/:id/merge_requests/:iid/closes_issues`. */
  closesIssueIids: number[];
  mergeRequest: { title: string; description: string | null; sourceBranch: string };
  /** Issues of this project the task snapshotted: description and comments. */
  issues: Array<{ iid: number; description: string | null; notes: string[] }>;
}

export interface GitReviewViewVerifierInput {
  /** The lifecycle workspace. */
  cwd: string;
  headSha: string;
  trustedBare?: boolean;
  /** Length of the review task's parsed `comments[]`. */
  findingCount: number;
  ticket: ReviewViewTicketContext;
  /** §18.4: where `run` evidence is checked; absent leaves `run` unverified. */
  runs?: RunEvidenceSources;
  /**
   * §18.5 ③: the head's code index. A `graph` caller in an indexed file must
   * then really reference the symbol — an edge on that line to a symbol of
   * that name — not merely have its name in the text.
   */
  codeIndex?: CodeIndex;
}

const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

export function createGitReviewViewVerifier(input: GitReviewViewVerifierInput): ReviewViewVerifier {
  const files = new Map<string, Promise<string | undefined>>();

  const git = async (args: string[], signal: AbortSignal): Promise<string> => {
    const safety = input.trustedBare
      ? ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "diff.external="]
      : [];
    return (await execFileAsync("git", [...safety, ...args], { cwd: input.cwd, signal, maxBuffer: 64 * 1024 * 1024,
      ...(input.trustedBare ? { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: input.cwd,
        XDG_CONFIG_HOME: input.cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" } } : {}),
    })).stdout;
  };

  /** File content at headSha, or undefined when it does not exist there. Cached per path. */
  const readFile = (path: string, signal: AbortSignal): Promise<string | undefined> => {
    let pending = files.get(path);
    if (!pending) {
      pending = isSafeRepoPath(path)
        ? git(["show", `${input.headSha}:${path}`], signal).catch(() => undefined)
        : Promise.resolve(undefined);
      files.set(path, pending);
    }
    return pending;
  };

  const run = input.runs ? createRunEvidenceChecker(input.runs) : undefined;

  return {
    ...(run ? { run } : {}),

    async source(evidence: SourceEvidence, signal) {
      const content = await readFile(evidence.path, signal);
      if (content === undefined) {
        return fail(`headSha 上不存在文件 ${evidence.path}`);
      }
      const lineCount = splitLines(content).length;
      const endLine = evidence.endLine ?? evidence.startLine;
      if (evidence.startLine < 1 || endLine < evidence.startLine || endLine > lineCount) {
        return fail(`行号 ${evidence.startLine}-${endLine} 超出文件范围（共 ${lineCount} 行）`);
      }
      return ok();
    },

    async doc(evidence: DocEvidence, signal) {
      const content = await readFile(evidence.path, signal);
      if (content === undefined) {
        return fail(`headSha 上不存在文件 ${evidence.path}`);
      }
      const quote = normalizeMarkdownText(evidence.quote);
      if (quote === "" || !normalizeMarkdownText(content).includes(quote)) {
        return fail(`${evidence.path} 中找不到引用的原文`);
      }
      return ok();
    },

    async history(evidence: HistoryEvidence, signal) {
      if (!COMMIT_SHA.test(evidence.commitSha)) {
        return fail(`${evidence.commitSha} 不是合法的提交 sha`);
      }
      let type: string;
      try {
        type = (await git(["cat-file", "-t", evidence.commitSha], signal)).trim();
      } catch {
        return fail(`仓库中找不到提交 ${evidence.commitSha}`);
      }
      if (type !== "commit") {
        return fail(`${evidence.commitSha} 不是提交（${type}）`);
      }
      try {
        await git(["merge-base", "--is-ancestor", evidence.commitSha, input.headSha], signal);
      } catch {
        return fail(`提交 ${evidence.commitSha} 不是 headSha 的祖先`);
      }
      if (evidence.quote !== undefined) {
        const shown = await git(["show", "--no-color", "--no-ext-diff", "--format=%B", evidence.commitSha], signal);
        const quote = collapseWhitespace(evidence.quote);
        if (quote === "" || !collapseWhitespace(shown).includes(quote)) {
          return fail(`提交 ${evidence.commitSha} 的说明和 diff 中都找不到引用的原文`);
        }
      }
      return ok();
    },

    async ticket(evidence: TicketEvidence) {
      const issue = input.ticket.issues.find((candidate) => candidate.iid === evidence.issueIid);
      if (!issue) {
        return fail(`本项目的 GitLab 上下文里没有 issue #${evidence.issueIid}`);
      }
      if (!isIssueLinked(evidence.issueIid, input.ticket)) {
        return fail(`issue #${evidence.issueIid} 与本 MR 没有关联`);
      }
      const quote = normalizeMarkdownText(evidence.quote);
      const sources = [issue.description ?? "", ...issue.notes].map(normalizeMarkdownText);
      if (quote === "" || !sources.some((source) => source.includes(quote))) {
        return fail(`issue #${evidence.issueIid} 的描述和评论中找不到引用的原文`);
      }
      return ok();
    },

    async graph(evidence: GraphEvidence, signal) {
      if (evidence.symbol.trim() === "") {
        return fail("symbol 为空");
      }
      for (const caller of evidence.callers) {
        const content = await readFile(caller.path, signal);
        const text = content === undefined ? undefined : splitLines(content)[caller.line - 1];
        if (text === undefined) {
          return fail(`调用方 ${caller.path}:${caller.line} 在 headSha 上不存在`);
        }
        if (!text.includes(evidence.symbol)) {
          return fail(`调用方 ${caller.path}:${caller.line} 不包含 ${evidence.symbol}`);
        }
      }
      // §18.5 ③: an indexed caller line with an edge to a symbol of that name really references it. Without
      // one, the index only rules a line out when it *knows* what the line is: the declaration of a symbol of
      // that name (a caller pointing at the definition), or a comment. A call it has no edge for — a library
      // method of the same name (`map.has`), `store["save"]()` — keeps the text check (!235 review).
      const index = input.codeIndex;
      const name = lastIdentifier(evidence.symbol);
      if (index && index.headSha === input.headSha && name && index.symbolsNamed(name).length > 0) {
        for (const caller of evidence.callers) {
          if (!index.hasFile(caller.path)) continue;
          if (index.edgesAt(caller.path, caller.line).some((edge) => codeIndexNamesOf(edge.to).includes(name))) continue;
          if (index.symbolsNamed(name).some((id) => index.symbol(id)?.path === caller.path && index.symbol(id)?.nameLine === caller.line)) {
            return fail(`调用方 ${caller.path}:${caller.line} 是 ${evidence.symbol} 的声明，不是调用方（代码索引）`);
          }
          const text = splitLines((await readFile(caller.path, signal)) ?? "")[caller.line - 1]?.trim() ?? "";
          if (/^(\/\/|\/?\*)/.test(text)) {
            return fail(`调用方 ${caller.path}:${caller.line} 是注释，不是调用方`);
          }
        }
      }
      return ok();
    },

    async finding(evidence: FindingEvidence) {
      if (evidence.findingIndex >= 0 && evidence.findingIndex < input.findingCount) {
        return ok();
      }
      return fail(`review 结果中没有第 ${evidence.findingIndex} 条发现（共 ${input.findingCount} 条）`);
    },
  };
}

/** `store.has`, `useStore().has`, `TaskStore#addLog` → the last identifier (`has`, `addLog`). */
function lastIdentifier(symbol: string): string | undefined {
  return symbol.match(/[A-Za-z_$][\w$]*/g)?.at(-1);
}

function ok(): EvidenceCheck {
  return { verified: true };
}

function fail(note: string): EvidenceCheck {
  return { verified: false, note };
}

/** Lines of a file; a trailing newline does not add an empty last line. */
function splitLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/** Repository-relative and inside the tree; `git show <sha>:<path>` must not be pointed elsewhere. */
function isSafeRepoPath(path: string): boolean {
  return path !== "" && !path.startsWith("/") && !path.split("/").includes("..");
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * §4.1 doc / ticket comparison: whitespace collapsed and Markdown markup
 * removed on both sides, so a quote copied from rendered text still matches
 * the source. Links keep their text, emphasis/code/heading/quote markers and
 * list bullets go.
 */
export function normalizeMarkdownText(text: string): string {
  return collapseWhitespace(
    text
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
      .replace(/[*_`#>~|]/g, ""),
  );
}

/**
 * §4.1 ticket linkage: the issue is closed by the MR, or the MR title,
 * description or source branch names it.
 */
export function isIssueLinked(iid: number, ticket: ReviewViewTicketContext): boolean {
  if (ticket.closesIssueIids.includes(iid)) {
    return true;
  }
  const reference = new RegExp(`(?:^|[^\\w&!])#${iid}(?!\\d)|/issues/${iid}(?!\\d)`);
  const { title, description, sourceBranch } = ticket.mergeRequest;
  if (reference.test(title) || reference.test(description ?? "")) {
    return true;
  }
  return new RegExp(`(?:^|\\D)${iid}(?:\\D|$)`).test(sourceBranch);
}
