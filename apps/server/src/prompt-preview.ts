/**
 * Prompt layers, segments and the per-slot preview
 * (docs/design/slot-prompt-preview-plan.md §2–§3).
 *
 * Nothing here writes prompt text: every preview is the real
 * `buildPromptWithComposition` run on a placeholder task, and every segment is
 * a slice of that exact prompt.
 */
import path from "node:path";

import {
  PROMPT_BLOCKS,
  type GitLabContextSnapshot,
  type PromptLanguage,
  type PromptLayer,
  type PromptSegment,
  type PromptSkippedBlock,
  type RoutedSkillRecord,
  type SkillSnapshot,
  type Task,
  type TriggerType,
} from "@ci-agent/shared";

import type { ResolvedRunnerContextReuse } from "./context-reuse.ts";
import { buildPromptWithComposition, promptOptionsFromResolved, type PromptBlockText, type PromptOptions } from "./prompts.ts";
import { SKILL_ROLES, SLOT_TRIGGER_LABELS, type SkillRoleDefinition } from "./skill-roles.ts";
import { mergeSkillBindings, SkillResolver, type ResolvedTaskSkills } from "./skills/resolver.ts";
import type { SkillStore } from "./skills/store.ts";
import type { SkillBindingInput, SkillBindingRecord, SkillBindingScope } from "./skills/types.ts";
import type { SkillRegistryStore } from "./store.ts";

type BlockInput = Pick<PromptBlockText, "ordinal" | "blockId" | "content">;

/**
 * The project prompt, when configured, precedes the header and its common
 * opening blocks. The contract-precedence block closes the prompt.
 * Every other top-level block is tracked
 * where its trigger array splices it, so its ordinal is its place.
 */
const LEADING_BLOCKS = ["project-prompt", "header", "skill-prompt", "final-output-instructions", "runner-context-reuse"];
const TRAILING_BLOCKS = ["contract-precedence"];

function parentOf(block: BlockInput, present: ReadonlySet<string>): string | undefined {
  const parent = PROMPT_BLOCKS[block.blockId]?.parent;
  return parent && present.has(parent) ? parent : undefined;
}

/** Top-level blocks (not nested in another block's text) in the order the prompt places them. */
export function orderTopLevelBlocks<T extends BlockInput>(blocks: readonly T[]): T[] {
  const present = new Set(blocks.map((block) => block.blockId));
  const rank = (block: T): number => {
    const leading = LEADING_BLOCKS.indexOf(block.blockId);
    if (leading >= 0) return leading - LEADING_BLOCKS.length;
    return TRAILING_BLOCKS.includes(block.blockId) ? Number.MAX_SAFE_INTEGER : block.ordinal;
  };
  return blocks
    .filter((block) => !parentOf(block, present))
    .sort((a, b) => rank(a) - rank(b) || a.ordinal - b.ordinal);
}

interface Placed {
  block: BlockInput;
  start: number;
  end: number;
  children: Placed[];
}

/**
 * Finds each block's text in `text` (offset `base`), in the given order: the
 * next occurrence at or after the previous block, else the first occurrence
 * that overlaps nothing placed yet. Blocks whose text is empty or absent are
 * left out; their text, if any, then shows up as an unlabelled stretch.
 */
function place(text: string, base: number, blocks: readonly BlockInput[]): Placed[] {
  const placed: Placed[] = [];
  const overlaps = (start: number, end: number) => placed.some((item) => start < item.end && item.start < end);
  let cursor = base;
  for (const block of blocks) {
    if (block.content === "") continue;
    let at = text.indexOf(block.content, cursor - base);
    if (at >= 0 && overlaps(base + at, base + at + block.content.length)) at = -1;
    if (at < 0) {
      for (let from = text.indexOf(block.content); from >= 0; from = text.indexOf(block.content, from + 1)) {
        if (!overlaps(base + from, base + from + block.content.length)) {
          at = from;
          break;
        }
      }
    }
    if (at < 0) continue;
    const start = base + at;
    placed.push({ block, start, end: start + block.content.length, children: [] });
    cursor = start + block.content.length;
  }
  return placed.sort((a, b) => a.start - b.start);
}

/**
 * Cuts `prompt` into segments, each labelled with the innermost block that
 * wrote it (plan §3.4). A nested block (inside `header` or `routed-skill`)
 * splits its parent, and the parent's remaining pieces keep the parent's id.
 * Text no block covers comes out as `separator`: after stage A that is only
 * the blank lines joining blocks, which tests/prompt-segments.test.ts asserts.
 *
 * Segments always concatenate back to `prompt` exactly.
 */
export function segmentPrompt(prompt: string, blockTexts: readonly BlockInput[]): PromptSegment[] {
  const present = new Set(blockTexts.map((block) => block.blockId));
  const top = place(prompt, 0, orderTopLevelBlocks(blockTexts));
  for (const parent of top) {
    const children = blockTexts
      .filter((block) => parentOf(block, present) === parent.block.blockId)
      .sort((a, b) => a.ordinal - b.ordinal);
    if (children.length > 0) parent.children = place(parent.block.content, parent.start, children);
  }

  const segments: PromptSegment[] = [];
  const push = (segment: PromptSegment) => {
    if (segment.text !== "") segments.push(segment);
  };
  const layerOf = (id: string) => PROMPT_BLOCKS[id]?.layer ?? "contract";
  let cursor = 0;
  for (const item of top) {
    push({ blockId: null, layer: "separator", text: prompt.slice(cursor, item.start) });
    const id = item.block.blockId;
    let inner = item.start;
    for (const child of item.children) {
      push({ blockId: id, layer: layerOf(id), text: prompt.slice(inner, child.start) });
      push({ blockId: child.block.blockId, layer: layerOf(child.block.blockId), parent: id, text: prompt.slice(child.start, child.end) });
      inner = child.end;
    }
    push({ blockId: id, layer: layerOf(id), text: prompt.slice(inner, item.end) });
    cursor = item.end;
  }
  push({ blockId: null, layer: "separator", text: prompt.slice(cursor) });
  return segments;
}

/**
 * A task's prompt rebuilt from its stored block texts, for the provenance
 * view: the full prompt itself is not stored, only its blocks. Top-level
 * blocks are joined with the blank line every trigger array joins with, so
 * the result reads as the prompt that ran; where a trigger joined an absent
 * optional part, the original had an extra blank line that is not rebuilt.
 */
export function rebuildPromptFromBlocks(blockTexts: readonly BlockInput[]): { prompt: string; segments: PromptSegment[] } {
  const prompt = orderTopLevelBlocks(blockTexts)
    .map((block) => block.content)
    .filter((content) => content !== "")
    .join("\n\n");
  return { prompt, segments: segmentPrompt(prompt, blockTexts) };
}

// ---------------------------------------------------------------------------
// Placeholder sample tasks (plan §3.3)
// ---------------------------------------------------------------------------

/**
 * What the preview puts where a real task carries facts. Fixed `<中文名>`
 * strings (Q1): the real renderers run on them unchanged, and the preview
 * finds them again by literal match to mark them.
 */
export const PREVIEW_PLACEHOLDER = {
  mrIid: "<MR 编号>",
  mrTitle: "<MR 标题>",
  mrUrl: "<MR 链接>",
  sourceBranch: "<源分支>",
  targetBranch: "<目标分支>",
  headSha: "<head 提交>",
  snapshotId: "<上下文快照 ID>",
  fetchedAt: "<抓取时间>",
  discussionId: "<讨论 ID>",
  filePath: "<文件路径>",
  line: "<行号>",
  noteId: "<评论 ID>",
  author: "<作者>",
  noteTime: "<评论时间>",
  noteBody: "<评论正文>",
  issueIid: "<Issue 编号>",
  issueTitle: "<Issue 标题>",
  issueDescription: "<Issue 描述>",
  issueNote: "<Issue 评论>",
  label: "<标签>",
  instruction: "<你在 /fix 中写的指令>",
  item1: "<条目 1>",
  item2: "<条目 2>",
  feedback: "<维护者反馈>",
  reviewer: "<评审人>",
  suggestion: "<评审建议正文>",
  pipelineId: "<流水线 ID>",
  pipelineUrl: "<流水线链接>",
  pipelineNote: "<流水线失败说明>",
  job: "<失败 job>",
  jobStage: "<阶段>",
  jobUrl: "<job 链接>",
  trace: "<日志摘要>",
  planArtifact: "<计划制品 ID>",
  planHash: "<计划 hash>",
  annotation: "<批注链接>",
  planSource: "<计划原文链接>",
  intent: "<意图>",
  actor: "<操作人>",
  projectId: "<项目 ID>",
  projectPath: "<项目路径>",
  projectInGroup: "<项目>",
  selenium: "<Selenium 地址>",
  browserDir: "<浏览器制品目录>",
  integrationUrl: "<联调地址>",
  warning: "<运行时警告>",
  slotText: "<槽位文本>",
} as const;

const PLACEHOLDER_VALUES: readonly string[] = [...new Set(Object.values(PREVIEW_PLACEHOLDER))];

export interface PreviewProject {
  id: string;
  pathWithNamespace: string;
}

export type PreviewIntegration = "default" | "mandatory" | "disabled";

export interface PreviewSample {
  /** Which integration-validation branch the sample takes (plan §3.3). */
  integration?: PreviewIntegration;
  /** Whether the sample env carries the browser stack's variables. */
  browserEnvironment?: boolean;
  /** The deployment's first `INTEGRATION_PARAM_PREFIXES` entry, for a `mandatory` sample. */
  integrationPrefix?: string;
}

const ISSUE_TRIGGERS = new Set<TriggerType>([
  "ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLANNED_IMPLEMENTATION",
]);

/** The command a trigger's task carries, with placeholder text. */
function previewCommand(trigger: TriggerType, integration: PreviewIntegration): Task["command"] | undefined {
  const P = PREVIEW_PLACEHOLDER;
  switch (trigger) {
    case "SLASH_FIX":
    case "MR_FIX_PLAN":
      return { kind: "fix", instruction: P.instruction } as Task["command"];
    case "SLASH_BATCH":
      return { kind: "batch", items: [P.item1, P.item2] } as Task["command"];
    case "MR_FIX_PLAN_REVISED":
    case "ISSUE_PLAN_REVISED":
      return { kind: "plan", feedback: P.feedback } as Task["command"];
    case "MR_ASSIGNED_REVIEW":
    case "MR_UPDATED_REVIEW":
    case "SLASH_REVIEW":
      return integration === "disabled" ? { kind: "review", integration: false } as Task["command"] : undefined;
    default:
      return undefined;
  }
}

/** The payload a trigger's task carries; only the part its prompt reads, so no other source leaks in. */
function previewPayload(trigger: TriggerType): unknown {
  const P = PREVIEW_PLACEHOLDER;
  switch (trigger) {
    case "MR_REVIEW_FOLLOWUP":
      return { reviewFollowup: { discussionId: P.discussionId, noteId: P.noteId, noteBody: P.suggestion, authorUsername: P.reviewer } };
    case "MR_AUTO_FIX": {
      const note = { kind: "note", authorUsername: P.author, discussionId: P.discussionId, noteId: P.noteId, filePath: `${P.filePath}:${P.line}`, noteBody: P.noteBody };
      return {
        autoFix: {
          source: note,
          sources: [note, { kind: "pipeline", noteBody: P.pipelineNote }],
          pipeline: { id: P.pipelineId, url: P.pipelineUrl, failedJobs: [{ id: P.jobUrl, name: P.job, stage: P.jobStage, webUrl: P.jobUrl, traceSummary: P.trace }] },
        },
      };
    }
    case "MR_FIX_PLAN_APPROVED_IMPLEMENTATION":
    case "ISSUE_PLAN_APPROVED_IMPLEMENTATION":
      return { approvedPlan: { artifactId: P.planArtifact, planHash: P.planHash, plannotatorUrl: P.annotation, publicSourceUrl: P.planSource } };
    case "ISSUE_PLANNED_IMPLEMENTATION":
      return { issueAutomation: { intent: P.intent, labels: [P.label], actorUsername: P.actor } };
    default:
      return undefined;
  }
}

/**
 * A placeholder task for `trigger`, with the context snapshot and runner env
 * its prompt reads (plan §3.3). Strings are placeholders and counts are real:
 * one discussion, one note, one failed job. The env holds key names and
 * placeholder values only — never `runnerEnvForTask`, whose values are secrets.
 */
export function previewTask(
  trigger: TriggerType,
  project: PreviewProject,
  sample: PreviewSample = {},
): { task: Task; snapshot: GitLabContextSnapshot; runnerEnv: Record<string, string> } {
  const P = PREVIEW_PLACEHOLDER;
  const integration = sample.integration ?? "default";
  const issueTask = ISSUE_TRIGGERS.has(trigger);
  const mergeRequest = { iid: P.mrIid, title: P.mrTitle, sourceBranch: P.sourceBranch, targetBranch: P.targetBranch, webUrl: P.mrUrl };
  const issue = { iid: P.issueIid, title: P.issueTitle, description: P.issueDescription };
  const command = previewCommand(trigger, integration);
  const payload = previewPayload(trigger);
  const task = {
    id: "preview",
    trigger,
    status: "PENDING",
    project: { id: project.id, pathWithNamespace: project.pathWithNamespace },
    agent: "codex",
    dedupeKey: "preview",
    createdAt: new Date(0).toISOString(),
    ...(issueTask ? { issue } : { mergeRequest, headSha: P.headSha }),
    ...(command ? { command } : {}),
    ...(payload ? { payload } : {}),
  } as unknown as Task;
  const detected = integration === "mandatory";
  const common = {
    contextSnapshotId: P.snapshotId,
    taskId: "preview",
    trigger,
    contextFetchedAt: P.fetchedAt,
    maxItems: 1,
    maxBytes: 1,
    includedBytes: 1,
    truncated: false,
    omittedItemCount: 0,
    redaction: { applied: false, rules: [] },
    integrationParametersDetected: detected,
  };
  const note = { id: P.noteId, authorUsername: P.author, createdAt: P.noteTime };
  const snapshot = (issueTask
    ? { ...common, selector: "issue-plan", issue: { ...issue, labels: [P.label] }, notes: [{ ...note, body: P.issueNote }] }
    : {
      ...common,
      selector: "preview",
      mergeRequest: { iid: P.mrIid },
      discussions: [{ id: P.discussionId, filePath: P.filePath, line: P.line, notes: [{ ...note, body: P.noteBody }] }],
    }) as unknown as GitLabContextSnapshot;
  const runnerEnv: Record<string, string> = {
    ...(sample.browserEnvironment ? { SELENIUM_REMOTE_URL: P.selenium, BROWSER_TASK_ARTIFACT_DIR: P.browserDir } : {}),
    ...(detected && sample.integrationPrefix ? { [`${sample.integrationPrefix}API_URL`]: P.integrationUrl } : {}),
  };
  return { task, snapshot, runnerEnv };
}

/** Where each placeholder sits in `text`, for the console to mark. */
export function placeholdersIn(text: string): Array<{ offset: number; length: number; label: string }> {
  const found: Array<{ offset: number; length: number; label: string }> = [];
  for (const value of PLACEHOLDER_VALUES) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
      found.push({ offset: at, length: value.length, label: value.slice(1, -1) });
    }
  }
  return found.sort((a, b) => a.offset - b.offset);
}

// ---------------------------------------------------------------------------
// Per-slot block lists (plan §2.4)
// ---------------------------------------------------------------------------

export interface SlotLayoutBlock {
  id: string;
  layer: PromptLayer;
  label: string;
  summary: string;
  condition?: string;
  parent?: string;
  /** The slot's own position: a binding's skill or text goes here. */
  slot?: true;
  /** The generic blocks a binding at this position replaces. */
  replaces?: string[];
}

export interface SlotLayout {
  trigger: TriggerType;
  triggerLabel: string;
  blocks: SlotLayoutBlock[];
}

const LAYOUT_PREFIX = "<联调前缀>_";

/**
 * Builds `trigger`'s prompt with every optional block switched on: a loaded
 * package (browser tool contract, skill index), browser and integration env,
 * design sources, a runtime warning, a context-reuse notice.
 */
function layoutBuild(trigger: TriggerType, options: PromptOptions) {
  const P = PREVIEW_PLACEHOLDER;
  const { task, snapshot, runnerEnv } = previewTask(
    trigger,
    { id: P.projectId, pathWithNamespace: P.projectPath },
    { integration: "default", browserEnvironment: true },
  );
  const skill: SkillSnapshot = {
    id: "preview-skill",
    taskId: "preview",
    name: "<技能包>:<技能>",
    source: "package",
    contentHash: "",
    content: "---\nname: <技能>\ndescription: <技能说明>\n---\n",
    filePath: "<技能文件路径>",
    packageName: "<技能包>",
    packageSha: "",
    createdAt: new Date(0).toISOString(),
  } as SkillSnapshot;
  const reuse = { inheritContext: false, target: { kind: "merge_request" }, disabledReason: "no_inherit_context_flag" } as unknown as ResolvedRunnerContextReuse;
  return buildPromptWithComposition(
    task,
    [skill],
    snapshot,
    reuse,
    { ...runnerEnv, [`${LAYOUT_PREFIX}API_URL`]: P.integrationUrl },
    [P.warning],
    { integrationParamPrefixes: [LAYOUT_PREFIX], promptLanguage: "en", playwrightBrowser: true, ...options },
  );
}

/** A prompt's blocks in prompt order: one entry per block, its nested blocks right after it. */
function blockSequence(prompt: string, blockTexts: readonly BlockInput[]): Array<{ id: string; parent?: string }> {
  const sequence: Array<{ id: string; parent?: string }> = [];
  for (const segment of segmentPrompt(prompt, blockTexts)) {
    if (segment.blockId === null || segment.text.trim() === "") continue;
    const last = sequence.at(-1);
    if (last?.id === segment.blockId && last.parent === segment.parent) continue;
    // A parent resumed after one of its nested blocks shows once.
    if (!segment.parent && last?.parent === segment.blockId) continue;
    sequence.push({ id: segment.blockId, ...(segment.parent ? { parent: segment.parent } : {}) });
  }
  return sequence;
}

function layoutBlock(id: string, parent?: string): SlotLayoutBlock {
  const meta = PROMPT_BLOCKS[id];
  return {
    id,
    layer: meta?.layer ?? "contract",
    label: meta?.label ?? id,
    summary: meta?.summary ?? "",
    ...(meta?.condition ? { condition: meta.condition } : {}),
    ...(parent ? { parent } : {}),
  };
}

/**
 * One trigger's block list, derived from its real prompt rather than written
 * by hand (plan §2.4): built once unbound, where the generic methodology
 * sits, and once with a placeholder text bound, where routed-skill sits. The
 * two positions are the same by construction; the slot pseudo-block takes it.
 */
export function slotLayout(role: SkillRoleDefinition, trigger: TriggerType): SlotLayout {
  const unbound = layoutBuild(trigger, {});
  const bound = layoutBuild(trigger, { roleText: { role: role.id, text: PREVIEW_PLACEHOLDER.slotText, scopeKind: "project" } });
  const generic = blockSequence(unbound.prompt, unbound.blockTexts);
  const routed = blockSequence(bound.prompt, bound.blockTexts).filter((entry) => entry.parent !== "routed-skill");
  const slotAt = routed.findIndex((entry) => entry.id === "routed-skill");
  const replaced = generic.filter((entry) => role.genericMethodologyBlockIds.includes(entry.id)).map((entry) => entry.id);
  const withoutGeneric = generic.filter((entry) => !role.genericMethodologyBlockIds.includes(entry.id));
  const blocks = withoutGeneric.map((entry) => layoutBlock(entry.id, entry.parent));
  blocks.splice(slotAt < 0 ? blocks.length : slotAt, 0, {
    id: "slot",
    layer: "methodology",
    label: "槽位方法（可替换）",
    summary: "槽位绑定的技能或自定义文本放在这里，替换通用方法；未绑定时注入通用方法。绑定技能时这里还会附上技能适配说明（契约）",
    slot: true,
    replaces: replaced,
  });
  return { trigger, triggerLabel: SLOT_TRIGGER_LABELS[trigger] ?? trigger, blocks };
}

let cachedLayouts: Map<string, SlotLayout[]> | undefined;

/** Every slot's block lists, one per trigger. Depends on code only, so built once per process. */
export function slotLayouts(): ReadonlyMap<string, SlotLayout[]> {
  cachedLayouts ??= new Map(SKILL_ROLES.map((role) => [role.id, role.triggers.map((trigger) => slotLayout(role, trigger))]));
  return cachedLayouts;
}

/**
 * What a slot's skill or text can never change, in the console's words,
 * derived from its layouts. A contract block that only some triggers carry
 * (the result contract is not in `/fix --no-plan` or `/batch`) names them.
 */
export function slotContractSummary(layouts: readonly SlotLayout[]): string[] {
  const order: string[] = [];
  const triggers = new Map<string, string[]>();
  for (const layout of layouts) {
    for (const block of layout.blocks) {
      if (block.layer !== "contract") continue;
      if (!triggers.has(block.id)) {
        order.push(block.id);
        triggers.set(block.id, []);
      }
      const seen = triggers.get(block.id)!;
      if (!seen.includes(layout.triggerLabel)) seen.push(layout.triggerLabel);
    }
  }
  // contract-precedence closes every prompt, so it closes the list too.
  order.sort((a, b) => Number(a === "contract-precedence") - Number(b === "contract-precedence"));
  return order.map((id) => {
    const meta = PROMPT_BLOCKS[id];
    // A branch-selecting condition is already in the summary; an injection condition is not.
    const summary = `${meta?.summary ?? id}${meta?.condition && !meta.condition.startsWith("按") ? `（${meta.condition}）` : ""}`;
    const only = triggers.get(id)!;
    return only.length < layouts.length ? `${summary}（仅：${only.join("、")}）` : summary;
  });
}

// ---------------------------------------------------------------------------
// Binding preview (plan §3.1–§3.3, stage C)
// ---------------------------------------------------------------------------

export interface PreviewSegment extends PromptSegment {
  label?: string;
  /** Placeholder positions inside this segment's text. */
  placeholders?: Array<{ offset: number; length: number; label: string }>;
  /** The slot text the binding wrote: the only part of the prompt a user edits. */
  editable?: true;
  /** Which layer's binding wrote an editable segment, and whether it is the unsaved draft. */
  source?: { scopeKind: SkillBindingScope["scopeKind"]; scopeRef?: string; draft: boolean };
}

export interface SlotPreview {
  role: string;
  trigger: TriggerType;
  availableTriggers: TriggerType[];
  routedSkill?: RoutedSkillRecord;
  /** The layer whose binding fills the slot; absent when the generic methodology runs. */
  effectiveFrom?: { scopeKind: SkillBindingScope["scopeKind"]; scopeRef?: string; draft: boolean };
  promptHash: string;
  chars: number;
  /** `chars / 4`: agents tokenize differently, so this is an estimate only. */
  approxTokens: number;
  segments: PreviewSegment[];
  skippedBlocks: PromptSkippedBlock[];
  /** The skill index entries, by why each is listed. */
  skillIndex: Array<{ skill: string; kind: "slot" | "extra" | "package-sibling" }>;
  /** The resolver's warnings: a bound package deleted, delisted, unsynced… */
  warnings: string[];
}

/**
 * Renders one preview from a sample task and its resolved skills, the same
 * call the worker makes (`buildPromptWithComposition` with
 * `promptOptionsFromResolved`), then cuts the prompt into labelled segments.
 */
export function renderPreview(input: {
  task: Task;
  snapshot?: GitLabContextSnapshot;
  runnerEnv?: Record<string, string>;
  resolved: Pick<ResolvedTaskSkills, "snapshots" | "roleSkill" | "roleText" | "roleSkillProblem">;
  integrationParamPrefixes: readonly string[];
  /** Where the slot's binding came from, to label its text. */
  effectiveFrom?: SlotPreview["effectiveFrom"];
  /** Extra prompt inputs a caller previews, e.g. the project profile block. */
  promptOptions?: Pick<PromptOptions, "projectProfile" | "modulePrompts" | "promptLanguage" | "playwrightBrowser">;
}): Pick<SlotPreview, "routedSkill" | "promptHash" | "chars" | "approxTokens" | "segments" | "skippedBlocks"> & { prompt: string } {
  const { prompt, composition, blockTexts } = buildPromptWithComposition(
    input.task,
    input.resolved.snapshots,
    input.snapshot,
    undefined,
    input.runnerEnv,
    [],
    { integrationParamPrefixes: input.integrationParamPrefixes, ...promptOptionsFromResolved(input.resolved), ...input.promptOptions },
  );
  const segments: PreviewSegment[] = segmentPrompt(prompt, blockTexts).map((segment) => {
    const meta = segment.blockId ? PROMPT_BLOCKS[segment.blockId] : undefined;
    const placeholders = segment.layer === "context" ? placeholdersIn(segment.text) : [];
    return {
      ...segment,
      ...(meta ? { label: meta.label } : {}),
      ...(placeholders.length > 0 ? { placeholders } : {}),
      ...(meta?.editable ? { editable: true as const, ...(input.effectiveFrom ? { source: input.effectiveFrom } : {}) } : {}),
    };
  });
  return {
    prompt,
    ...(composition.routedSkill ? { routedSkill: composition.routedSkill } : {}),
    promptHash: composition.promptHash,
    chars: prompt.length,
    approxTokens: Math.ceil(prompt.length / 4),
    segments,
    skippedBlocks: composition.skippedBlocks ?? [],
  };
}

export interface BindingPreviewDeps {
  store: Pick<SkillRegistryStore, "listSkillBindings" | "getSkillSource">;
  skillStore: Pick<SkillStore, "versionPath" | "hasVersion" | "readVersionManifest">;
  integrationParamPrefixes: readonly string[];
  /** Whether the deployment runs the browser stack: the sample env follows it by default. */
  browserEnvironment: boolean;
  promptLanguage?: PromptLanguage;
}

export interface BindingPreviewRequest {
  /** The scope being edited and its resolution chain, as the bindings GET resolves them. */
  scope: SkillBindingScope;
  chain: readonly SkillBindingScope[];
  /** project scope: the real project (Q2); group / system: placeholders. */
  project: PreviewProject & { resolverId?: string };
  /** The unsaved binding for `scope`, already normalized like a PUT; absent = the saved one. */
  draft?: SkillBindingInput;
  roles?: readonly string[];
  triggers?: Readonly<Record<string, string>>;
  sample?: Pick<PreviewSample, "integration" | "browserEnvironment">;
}

const scopeKey = (scope: SkillBindingScope) => `${scope.scopeKind}:${scope.scopeKind === "system" ? "" : scope.scopeRef ?? ""}`;

/**
 * Previews the prompt each slot's tasks would get under a scope's binding —
 * saved, or an unsaved draft in its place. Bindings resolve through the real
 * `SkillResolver` against a store that answers with the saved rows and the
 * draft swapped in for this scope; nothing is written. Skill files are not
 * read: the index line of each skill is built from its version manifest, the
 * same name, description and path the real index shows.
 */
export async function previewBindings(deps: BindingPreviewDeps, request: BindingPreviewRequest): Promise<SlotPreview[]> {
  const rowsFor = async (chain: SkillBindingScope[]): Promise<SkillBindingRecord[]> => {
    const rows = await deps.store.listSkillBindings(chain);
    if (!request.draft) return rows;
    const key = scopeKey(request.scope);
    const saved = rows.find((row) => scopeKey(row) === key);
    const draftRow: SkillBindingRecord = {
      ...(saved ?? { id: "draft", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }),
      ...request.scope,
      roles: request.draft.roles,
      extraSkills: request.draft.extraSkills,
    };
    return [...rows.filter((row) => scopeKey(row) !== key), draftRow];
  };
  const store: BindingPreviewDeps["store"] = { listSkillBindings: rowsFor, getSkillSource: (name) => deps.store.getSkillSource(name) };
  // Skill index lines come from the manifest of the exact version loaded.
  const entries = new Map<string, { name: string; description?: string }>();
  const skillStore: BindingPreviewDeps["skillStore"] = {
    versionPath: (name, sha) => deps.skillStore.versionPath(name, sha),
    hasVersion: (name, sha) => deps.skillStore.hasVersion(name, sha),
    readVersionManifest: async (name, sha) => {
      const manifest = await deps.skillStore.readVersionManifest(name, sha);
      for (const entry of manifest?.skills ?? []) {
        entries.set(path.join(deps.skillStore.versionPath(name, sha), entry.path), entry);
      }
      return manifest;
    },
  };
  const resolver = new SkillResolver({
    store,
    skillStore,
    readFileImpl: async (filePath) => {
      const entry = entries.get(filePath);
      if (!entry) throw new Error(`${filePath} is not in the version manifest`);
      return `---\nname: ${entry.name}\n${entry.description ? `description: ${entry.description}\n` : ""}---\n`;
    },
  });

  const merged = mergeSkillBindings(request.chain, await rowsFor([...request.chain]));
  const extras = new Set(merged.extraSkills.map((ref) => ref.skill));
  const draftRoles = new Set(Object.keys(request.draft?.roles ?? {}));
  const sample: PreviewSample = {
    integration: request.sample?.integration ?? "default",
    browserEnvironment: request.sample?.browserEnvironment ?? deps.browserEnvironment,
    ...(deps.integrationParamPrefixes[0] ? { integrationPrefix: deps.integrationParamPrefixes[0] } : {}),
  };
  const roles = SKILL_ROLES.filter((role) => !request.roles || request.roles.includes(role.id));
  const previews: SlotPreview[] = [];
  for (const role of roles) {
    const asked = request.triggers?.[role.id] as TriggerType | undefined;
    const trigger = asked && role.triggers.includes(asked) ? asked : role.previewTrigger;
    const { task, snapshot, runnerEnv } = previewTask(trigger, request.project, sample);
    const resolved = await resolver.resolve({
      taskId: "preview",
      trigger,
      ...(request.project.resolverId ? { projectId: request.project.resolverId } : {}),
      projectPath: request.project.pathWithNamespace,
    });
    const layer = merged.roleScopes[role.id];
    const effectiveFrom = layer && merged.roles[role.id]
      ? { ...layer, draft: Boolean(request.draft) && scopeKey(layer) === scopeKey(request.scope) && draftRoles.has(role.id) }
      : undefined;
    const rendered = renderPreview({
      task,
      snapshot,
      runnerEnv,
      resolved,
      integrationParamPrefixes: deps.integrationParamPrefixes,
      promptOptions: {
        promptLanguage: deps.promptLanguage,
        // Explicit samples simulate the task browser. A configured legacy
        // endpoint is only used when previewing deployment defaults.
        playwrightBrowser: request.sample?.browserEnvironment,
      },
      ...(effectiveFrom ? { effectiveFrom } : {}),
    });
    const { prompt: _prompt, ...view } = rendered;
    previews.push({
      role: role.id,
      trigger,
      availableTriggers: [...role.triggers],
      ...(effectiveFrom ? { effectiveFrom } : {}),
      ...view,
      skillIndex: resolved.snapshots.map((skill) => ({
        skill: skill.name,
        kind: skill.role === role.id ? "slot" : extras.has(skill.name) ? "extra" : "package-sibling",
      })),
      warnings: resolved.warnings,
    });
  }
  return previews;
}
