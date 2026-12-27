import type { Task } from "@ci-agent/shared";
import { z } from "zod";
import { agyPatchRole } from "./coding-agent-addons.ts";
import type { AppConfig } from "./config.ts";
import { isPinnedSubstrateReview } from "./runner-route.ts";
import { withBareCandidate } from "./runtime/substrate/git-candidate.ts";

type Config = Pick<AppConfig, "codingAgentAddons">;
const textLine = z.string().min(1).max(2048).refine(line =>
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(line) && line.trimEnd() === line);
const patch = z.object({
  path: z.string().max(240).regex(/^[\w][\w.-]*(?:\/[\w][\w.-]*)*$/),
  line: z.number().int().positive().max(1_000_000),
  before: textLine,
  after: textLine,
}).strict().refine(value => value.before !== value.after);

type Patch = z.infer<typeof patch>;

export const agyPatchInstructions = [
  "This is an AGY proposal only. Inspect the current file. Do not edit, run commands, commit, or push.",
  "Instead of a prose plan, return exactly one JSON object and nothing else.",
  'Use {"path":"relative/file.js","line":1,"before":"exact original line","after":"exact replacement line"}.',
  "Choose one existing text line. Include the original indentation. No tabs, trailing whitespace, hidden paths or extra fields.",
].join("\n");

export function isAgyPatchTask(task: Task, role: "plan" | "publish"): boolean {
  return task.agent === "addon-agy" && task.trigger === (role === "plan" ? "MR_FIX_PLAN" : "MR_FIX_PLAN_APPROVED_IMPLEMENTATION")
    && (task.payload as Record<string, unknown> | undefined)?.agyMrPatch === role;
}

export function requireAgyPatchTask(config: Config, task: Task, role: "plan" | "publish") {
  const mr = task.mergeRequest;
  if (!isAgyPatchTask(task, role) || agyPatchRole(config, task.agent, task.trigger, task.project) !== role
    || !mr || task.issue || !task.generation || !task.headSha || !/^[a-f0-9]{40}$/.test(task.headSha)
    || !mr.sourceBranch || !mr.targetBranch || mr.sourceBranch === mr.targetBranch || task.containerId
    || (mr.sourceProject && (mr.sourceProject.id !== task.project.id
      || mr.sourceProject.pathWithNamespace !== task.project.pathWithNamespace))
    || (mr.targetProject && (mr.targetProject.id !== task.project.id
      || mr.targetProject.pathWithNamespace !== task.project.pathWithNamespace))
    || (role === "plan" && (task.command?.kind !== "fix" || task.command.agent !== "addon-agy" || task.command.noPlan))) {
    throw new Error("AGY requires an explicitly selected, isolated proposal for the configured direct merge request");
  }
  return { project: task.project, sourceBranch: mr.sourceBranch, baseSha: task.headSha };
}

export function parseAgyPatch(output: string, adapterFrame = false): Patch {
  try {
    if (output.length <= 32_768) {
      const value = JSON.parse(output);
      if (!adapterFrame) return patch.parse(value);
      if (value.type === "result" && value.subtype === "success" && value.is_error === false && typeof value.result === "string") {
        return patch.parse(JSON.parse(value.result));
      }
    }
  } catch { /* The untrusted model response must not be copied into the error. */ }
  throw new Error("AGY must propose exactly one single-line replacement as JSON");
}

/** Rebuild only the displayed replacement, never import a worktree, index or ref from the agent. */
export async function withAgyPatchTree<T>(
  replacement: Patch, baseSha: string, prepare: (workspacePath: string) => Promise<void>, signal: AbortSignal,
  consume: (tree: { workspacePath: string; candidateTree: string }) => Promise<T>,
): Promise<T> {
  return withBareCandidate([baseSha], prepare, signal, async ({ workspacePath, git }) => {
    const { path, line, before, after } = replacement;
    const file = await git(["ls-tree", "-z", baseSha, "--", path], undefined, true);
    const entry = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(file);
    if (!entry || entry[3] !== path) throw new Error("AGY proposal requires an existing regular file");
    const content = await git(["cat-file", "blob", entry[2]!], undefined, true);
    if (content.includes("\0") || await git(["hash-object", "--stdin"], content) !== entry[2]) {
      throw new Error("AGY proposal requires UTF-8 text");
    }
    const lines = content.split("\n");
    const ending = lines[line - 1]?.endsWith("\r") ? "\r" : "";
    if (lines[line - 1] !== before + ending) throw new Error("AGY proposal does not match the original line");
    lines[line - 1] = after + ending;
    const blob = await git(["hash-object", "-w", "--stdin"], lines.join("\n"));
    await git(["read-tree", baseSha]);
    await git(["update-index", "--cacheinfo", entry[1]!, blob, path]);
    const candidateTree = await git(["write-tree"]);
    return consume({ workspacePath, candidateTree });
  });
}

/** The visible plan is the entire publication instruction. There is no separate executable patch. */
export function renderAgyPatchPlan(task: Task, replacement: Patch, candidateTree: string): string {
  const { path, line, before, after } = replacement;
  const mr = task.mergeRequest!;
  return [
    `# AGY · Merge Request !${mr.iid} · Fix Plan`, "",
    "```text",
    `Project: ${task.project.pathWithNamespace} (${task.project.id})`,
    `Task: ${task.id}`,
    `Branch: ${mr.sourceBranch} -> ${mr.targetBranch}`,
    `Head: ${task.headSha}`,
    `Generation: ${task.generation}`,
    `Tree: ${candidateTree}`,
    "```", "",
    "```diff", `--- a/${path}`, `+++ b/${path}`, `@@ -${line},1 +${line},1 @@`,
    `-${before}`, `+${after}`, "```", "",
  ].join("\n");
}

export function readApprovedAgyPatch(config: Config, task: Task, source: Task | undefined, markdown: string) {
  requireAgyPatchTask(config, task, "publish");
  if (!source || source.status !== "COMPLETED" || source.headSha !== task.headSha || source.generation !== task.generation
    || source.mergeRequest?.iid !== task.mergeRequest?.iid || source.mergeRequest?.sourceBranch !== task.mergeRequest?.sourceBranch
    || source.mergeRequest?.targetBranch !== task.mergeRequest?.targetBranch || isPinnedSubstrateReview(source) !== isPinnedSubstrateReview(task)) {
    throw new Error("AGY publication lost its original proposal or backend");
  }
  requireAgyPatchTask(config, source, "plan");
  const tree = /^Tree: ([a-f0-9]{40})$/m.exec(markdown)?.[1];
  const lines = markdown.split("\n");
  const result = patch.safeParse({
    path: lines.at(-7)?.slice(6), line: Number(/^@@ -(\d+),/.exec(lines.at(-5) ?? "")?.[1]),
    before: lines.at(-4)?.slice(1), after: lines.at(-3)?.slice(1),
  });
  if (!tree || !result.success || renderAgyPatchPlan(source, result.data, tree) !== markdown) {
    throw new Error("AGY approval requires the exact archived single-line proposal");
  }
  return { replacement: result.data, candidateTree: tree };
}
