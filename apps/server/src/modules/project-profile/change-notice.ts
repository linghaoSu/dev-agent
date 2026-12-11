/**
 * Project profile phase 3 (design §2.5.8, §2.6.7): change notices.
 *
 * A merged MR whose API changes are used downstream gets a draft written by
 * an agent (`PROFILE_CHANGE_NOTICE`), in a scratch directory like the
 * harvest task: no checkout, the input is one JSON file, the final message is
 * the draft JSON. A maintainer edits and publishes it; published notices are
 * what downstream reviews read (`upstream-notice`).
 */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { AgentName, ChangeNoticeItem, ChangeNoticeRecord, Task } from "@ci-agent/shared";

import { hostProjectPlatformInputWriter } from "../../agent-input-writer.ts";
import type { PreparedProjectPlatformInputs, ProjectPlatformInputWriter } from "../../ports/project-platform-input.ts";
import { extractBalancedJsonObjects, extractFencedJsonBlocks } from "../../json-extraction.ts";
import { CHANGE_NOTICE_INPUT_FILE } from "../../ports/project-platform-input.ts";
import { dockerProjectPlatformInputPath } from "../../workspace-container-path.ts";
import { impactTotals, impactedItems } from "./export-impact.ts";
import { resolveProjectTaskAgent } from "../../project-task-agent.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { PreferenceSettingsStore, ProjectProfileStore, TaskQueueStore } from "../../store.ts";

export const CHANGE_NOTICE_PAYLOAD_KEY = "changeNotice";
export { CHANGE_NOTICE_INPUT_FILE } from "../../ports/project-platform-input.ts";
/** `PROFILE_NOTICE_MONTHLY_LIMIT` default (§2.5.8). */
export const DEFAULT_NOTICE_MONTHLY_LIMIT = 20;
const MIGRATION_MAX = 400;
const EXAMPLE_MAX_LINES = 15;

export interface ChangeNoticeTaskPayload {
  mergeRequestIid: number;
  manual: boolean;
}

export function changeNoticeTaskPayload(payload: unknown): ChangeNoticeTaskPayload | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[CHANGE_NOTICE_PAYLOAD_KEY];
  if (typeof value !== "object" || value === null) return undefined;
  const { mergeRequestIid, manual } = value as { mergeRequestIid?: unknown; manual?: unknown };
  if (typeof mergeRequestIid !== "number" || !Number.isInteger(mergeRequestIid)) return undefined;
  return { mergeRequestIid, manual: manual === true };
}

const monthStart = (now: Date) => new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

export interface EnqueueChangeNoticeDeps {
  store: Pick<TaskQueueStore, "listProjectTasksByTrigger"> & Pick<ProjectProfileStore, "listExportChangeSets"> & Pick<PreferenceSettingsStore, "listRunPreferences">;
  /** Creates and queues through the module task port (consolidation-plan-2026-11 phase 2 2.0 E2b-1). */
  tasks: Pick<TaskEnqueuePort, "create" | "enqueue">;
  /** The deployment default; the project → group → system run preference comes first (`project-task-agent.ts`). */
  defaultAgent: AgentName;
  monthlyLimit?: number;
}

export type EnqueueChangeNoticeResult =
  | { status: "queued"; task: Task }
  | { status: "exists"; task: Task }
  | { status: "skipped"; reason: "no_impact" | "monthly_limit" }
  /** 阶段二 2.0 E2b-2：任务会路由到的运行环境不支持，没有建；reason 是中文说明。 */
  | { status: "refused"; reason: string };

/**
 * Queues a draft for a merged MR (§2.5.8): automatically once per MR and at
 * most `monthlyLimit` a month per project; manually (a maintainer's
 * 「生成草稿」/「重新生成」) once per MR and hour, outside the limit.
 */
export async function enqueueChangeNotice(
  deps: EnqueueChangeNoticeDeps,
  input: {
    project: { id: number; pathWithNamespace: string; webUrl?: string; defaultBranch?: string };
    mergeRequestIid: number;
    now: Date;
    manual?: { actor?: Task["triggerActor"] };
  },
): Promise<EnqueueChangeNoticeResult> {
  const sets = await deps.store.listExportChangeSets({ projectId: input.project.id, mergeRequestIid: input.mergeRequestIid });
  if (!sets.some((set) => impactedItems(set).length > 0)) return { status: "skipped", reason: "no_impact" };
  const recent = await deps.store.listProjectTasksByTrigger(input.project.id, "PROFILE_CHANGE_NOTICE", 200);
  // Manual: a request while one for the MR is still queued or running joins it; after it ended
  // (a failed draft included) a new one starts at once.
  const suffix = input.manual ? `${input.mergeRequestIid}:manual:${input.now.toISOString()}` : `${input.mergeRequestIid}`;
  const dedupeKey = `${input.project.id}:profile-change-notice:${suffix}`;
  const manualPrefix = `${input.project.id}:profile-change-notice:${input.mergeRequestIid}:manual:`;
  const existing = input.manual
    ? recent.find((task) => task.dedupeKey?.startsWith(manualPrefix) && (task.status === "PENDING" || task.status === "RUNNING"))
    : recent.find((task) => task.dedupeKey === dedupeKey);
  if (existing) return { status: "exists", task: existing };
  if (!input.manual) {
    const since = monthStart(input.now);
    const automatic = recent.filter((task) => task.createdAt >= since && changeNoticeTaskPayload(task.payload)?.manual === false);
    if (automatic.length >= (deps.monthlyLimit ?? DEFAULT_NOTICE_MONTHLY_LIMIT)) return { status: "skipped", reason: "monthly_limit" };
  }
  const { agent } = await resolveProjectTaskAgent(
    { store: deps.store, config: { defaultAgent: deps.defaultAgent } },
    { project: input.project },
  );
  const result = await deps.tasks.create({
    trigger: "PROFILE_CHANGE_NOTICE",
    project: {
      id: input.project.id,
      pathWithNamespace: input.project.pathWithNamespace,
      ...(input.project.webUrl ? { webUrl: input.project.webUrl } : {}),
      ...(input.project.defaultBranch ? { defaultBranch: input.project.defaultBranch } : {}),
    },
    agent,
    payload: { [CHANGE_NOTICE_PAYLOAD_KEY]: { mergeRequestIid: input.mergeRequestIid, manual: Boolean(input.manual) } },
    ...(input.manual?.actor ? { triggerActor: input.manual.actor } : {}),
    dedupeKey: suffix,
  });
  if ("refused" in result) return { status: "refused", reason: result.refused };
  if (!result.created) return { status: "exists", task: result.existing };
  await deps.tasks.enqueue(result.task.id);
  return { status: "queued", task: result.task };
}

export interface ChangeNoticeInput {
  mergeRequest: { iid: number; title: string; description: string; webUrl?: string };
  packageName: string;
  goModule: string | null;
  changes: Array<{
    changeId: string;
    exportName: string;
    schemaRef?: string;
    change: string;
    effect: string;
    before?: string;
    after?: string;
    declPath: string;
    declLine: number;
    downstream: { frontendProjects: number; goProjects: number; references: number };
    generatedNames?: { ts: string[]; go: string[] };
  }>;
}

export interface PreparedChangeNotice {
  dir: string;
  needsAgent: boolean;
  input?: ChangeNoticeInput;
  inputPath?: string;
  changeSetId?: string;
  impact: { projects: number; references: number };
}

export function changeNoticeDir(workspaceRoot: string, taskId: string): string {
  return path.join(workspaceRoot, ".profile-change-notice", taskId.replace(/[^A-Za-z0-9_-]/g, "_"));
}

export async function removeChangeNoticeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export interface ChangeNoticeRunDeps {
  store: Pick<ProjectProfileStore, "listExportChangeSets" | "listApiSchemaRoots" | "saveChangeNoticeDraft">;
  gitlab: {
    getMergeRequest(projectId: number, mergeRequestIid: number): Promise<{
      title?: string;
      description?: string | null;
      web_url?: string;
      state?: string;
      diff_refs?: { base_sha?: string | null; head_sha?: string | null } | null;
    }>;
  };
  workspaceRoot: string;
}

/** Writes the input file; no agent when the MR's change set has nothing used downstream any more. */
export async function prepareChangeNoticeRun(deps: ChangeNoticeRunDeps, task: Task, projectInputs?: PreparedProjectPlatformInputs): Promise<PreparedChangeNotice> {
  const payload = changeNoticeTaskPayload(task.payload);
  if (!payload) throw new Error("任务缺少变更须知参数");
  if (projectInputs) return prepareInDir(deps, task, payload, projectInputs.workspacePath, projectInputs.writer);
  const dir = changeNoticeDir(deps.workspaceRoot, task.id);
  await mkdir(dir, { recursive: true });
  try {
    return await prepareInDir(deps, task, payload, dir);
  } catch (error) {
    // The worker records the directory only once this returns: a failure here cleans up itself.
    await removeChangeNoticeDir(dir);
    throw error;
  }
}

async function prepareInDir(deps: ChangeNoticeRunDeps, task: Task, payload: ChangeNoticeTaskPayload, dir: string,
  writer?: ProjectPlatformInputWriter): Promise<PreparedChangeNotice> {
  const none: PreparedChangeNotice = { dir, needsAgent: false, impact: { projects: 0, references: 0 } };
  const mr = await deps.gitlab.getMergeRequest(task.project.id, payload.mergeRequestIid);
  // Only a merged MR's changes reach downstream.
  if (mr.state !== undefined && mr.state !== "merged") return none;
  const sets = await deps.store.listExportChangeSets({ projectId: task.project.id, mergeRequestIid: payload.mergeRequestIid });
  // The result for the commit that was merged: a change reverted by a later push is no notice.
  // Base and head both: an MR retargeted without new commits has another diff.
  const headSha = mr.diff_refs?.head_sha ?? undefined;
  const baseSha = mr.diff_refs?.base_sha ?? undefined;
  const set = headSha
    ? sets.find((candidate) => candidate.headSha === headSha && (!baseSha || candidate.baseSha === baseSha))
    : sets.find((candidate) => impactedItems(candidate).length > 0);
  if (!set || impactedItems(set).length === 0) return none;
  const roots = await deps.store.listApiSchemaRoots({ projectId: task.project.id });
  // The package is the one of the root that declares the changes: the deepest root holding the
  // first change's file; changes of other roots are left to their own notice.
  const rootOf = (file: string) =>
    roots.filter((root) => !root.rootPath || file === root.rootPath || file.startsWith(`${root.rootPath}/`)).sort((a, b) => b.rootPath.length - a.rootPath.length)[0];
  const ranked = impactedItems(set);
  const root = rootOf(ranked[0]!.declPath);
  const items = ranked.filter((item) => rootOf(item.declPath) === root);
  const totals = impactTotals(items);
  const input: ChangeNoticeInput = {
    mergeRequest: { iid: payload.mergeRequestIid, title: mr.title ?? "", description: (mr.description ?? "").slice(0, 6000), ...(mr.web_url ? { webUrl: mr.web_url } : {}) },
    packageName: root?.npmPackages[0] ?? root?.goModule ?? items[0]!.packageName,
    goModule: root?.goModule ?? null,
    changes: items.map((item) => ({
      changeId: item.changeId,
      exportName: item.exportName,
      ...(item.schemaRef ? { schemaRef: item.schemaRef } : {}),
      change: item.change,
      effect: item.effect,
      ...(item.before !== undefined ? { before: item.before } : {}),
      ...(item.after !== undefined ? { after: item.after } : {}),
      declPath: item.declPath,
      declLine: item.declLine,
      downstream: { frontendProjects: item.impact.byLanguage.ts.projects, goProjects: item.impact.byLanguage.go.projects, references: item.impact.references },
      ...(item.generatedNames ? { generatedNames: item.generatedNames } : {}),
    })),
  };
  writer ??= hostProjectPlatformInputWriter(dir, CHANGE_NOTICE_INPUT_FILE);
  await writer.writeInput(input, { mergeRequestIid: payload.mergeRequestIid });
  return { dir, needsAgent: true, input, inputPath: writer.path, changeSetId: set.id, impact: { projects: totals.projects, references: totals.references } };
}

export const CHANGE_NOTICE_STATEMENT = [
  "Task: Write migration notes for the downstream callers of API changes that this project just merged.",
  "Use only the supplied evidence and do not modify files, commit, or push.",
].join("\n\n");

export function changeNoticeInstructions(file = dockerProjectPlatformInputPath(CHANGE_NOTICE_INPUT_FILE)): string {
  return [
    `Input: \`${file}\`. Read it first.`,
    "- If the input includes `projectReference`, its `path` is a read-only checkout at `headSha`. Use it only to clarify the evidence in the input.",
    "- `mergeRequest`: the merged MR's title and description (the author's intent; it may name replacements or a transition period).",
    "- `changes`: every changed API element that downstream code uses, with `before` / `after`, whether it affects deployed callers as soon as this backend deploys (`effect: \"deploy\"`) or only when they upgrade (`\"upgrade\"`), and how many downstream projects and references use it. Downstream projects are deliberately not named.",
    "",
    "Write one note per change, for the people maintaining the callers:",
    "- `wire`: what deployed callers must do once this change is deployed (only for `effect: \"deploy\"`), e.g. which request field now has to be a UUID, which response field disappeared and what to read instead.",
    "- `upgrade`: what changes in code that upgrades the generated TS client / Go module (type errors, renamed names, new required fields). \"No code change\" is a valid answer.",
    "- `examples` (optional): short before → after snippets, `ts` for generated-TS-client callers and `go` for Go callers, at most 15 lines each.",
    "Use only what the input says or what follows from it; when the replacement is unknown, say so instead of guessing. Write the notes in the language of the MR description (Chinese if it is Chinese).",
    "",
    "Final answer: exactly one JSON object, nothing else:",
    "```json",
    "{ \"summary\": \"one sentence for all changes\", \"items\": [ { \"changeId\": \"<from input>\", \"wire\": \"…\", \"upgrade\": \"…\", \"examples\": { \"ts\": \"…\", \"go\": \"…\" } } ] }",
    "```",
    `Each \`wire\` / \`upgrade\` at most ${MIGRATION_MAX} characters. Every input change gets one item, in input order.`,
  ].join("\n");
}

const clip = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
};
const clipLines = (value: unknown): string | undefined => {
  const text = clip(value, 2000);
  return text ? text.split("\n").slice(0, EXAMPLE_MAX_LINES).join("\n") : undefined;
};

/** The agent's draft, matched back to the input changes; undefined when no JSON object could be read. */
export function parseChangeNoticeDraft(finalMessage: string, input: ChangeNoticeInput): { summary: string; items: ChangeNoticeItem[] } | undefined {
  const candidates = [...extractFencedJsonBlocks(finalMessage), ...extractBalancedJsonObjects(finalMessage)];
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { items?: unknown }).items)) continue;
    const draft = parsed as { summary?: unknown; items: Array<Record<string, unknown>> };
    const byId = new Map(draft.items.filter((item) => item && typeof item === "object").map((item) => [String(item.changeId ?? ""), item]));
    const anyIds = draft.items.some((item) => item && typeof item === "object" && typeof item.changeId === "string" && item.changeId);
    const items: ChangeNoticeItem[] = input.changes.map((change, index) => {
      // By id; by position only when the agent wrote no ids at all. An item it left out gets no
      // notes, never another change's.
      const written = byId.get(change.changeId) ?? (anyIds ? {} : draft.items[index] ?? {});
      const examples = written.examples && typeof written.examples === "object" ? (written.examples as Record<string, unknown>) : {};
      const ts = clipLines(examples.ts);
      const go = clipLines(examples.go);
      const wire = clip(written.wire, MIGRATION_MAX);
      const upgrade = clip(written.upgrade, MIGRATION_MAX);
      return {
        changeId: change.changeId,
        exportName: change.exportName,
        ...(change.generatedNames ? { generatedNames: change.generatedNames } : {}),
        ...(change.schemaRef ? { schemaRef: change.schemaRef } : {}),
        change: change.change as ChangeNoticeItem["change"],
        effect: change.effect as ChangeNoticeItem["effect"],
        ...(change.before !== undefined ? { before: change.before } : {}),
        ...(change.after !== undefined ? { after: change.after } : {}),
        ...(wire ? { wire } : {}),
        ...(upgrade ? { upgrade } : {}),
        ...(ts || go ? { examples: { ...(ts ? { ts } : {}), ...(go ? { go } : {}) } } : {}),
      };
    });
    const summary = clip(draft.summary, 200) ?? `${input.changes.length} 个被下游使用的接口有变化`;
    return { summary, items };
  }
  return undefined;
}

/** Stores the draft; throws when the agent's answer has no readable draft (the task fails, nothing is stored). */
export async function completeChangeNoticeRun(
  deps: Pick<ChangeNoticeRunDeps, "store">,
  task: Task,
  prepared: PreparedChangeNotice,
  finalMessage: string | undefined,
): Promise<ChangeNoticeRecord | undefined> {
  if (!prepared.needsAgent || !prepared.input) return undefined;
  const draft = finalMessage ? parseChangeNoticeDraft(finalMessage, prepared.input) : undefined;
  if (!draft) throw new Error("agent 没有给出可解析的变更须知 JSON");
  return deps.store.saveChangeNoticeDraft({
    providerProjectId: task.project.id,
    mergeRequestIid: prepared.input.mergeRequest.iid,
    packageName: prepared.input.packageName,
    goModule: prepared.input.goModule,
    exportChangeSetId: prepared.changeSetId ?? null,
    taskId: task.id,
    version: null,
    summary: draft.summary,
    items: draft.items,
    impact: prepared.impact,
  });
}
