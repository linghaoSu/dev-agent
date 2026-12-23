import { createHash } from "node:crypto";
import type {
  GitLabContextSnapshot,
  PromptComposition,
  PromptSkippedBlock,
  RoutedSkillRecord,
  SkillSnapshot,
  Task,
  TriggerType,
} from "@ci-agent/shared";
import { triggerTraits } from "./trigger-traits.ts";
import { renderSkillPrompt } from "@ci-agent/runner";
import { renderRunnerContextReuse, type ResolvedRunnerContextReuse } from "./context-reuse.ts";
import {
  APPROVED_PLAN_RESULT_CONTRACT,
  NATIVE_APPROVED_IMPLEMENTATION_RESULT_CONTRACT,
  NATIVE_IMPLEMENTATION_RESULT_CONTRACT,
  CONTRACT_PRECEDENCE,
  AUTO_FIX_RESULT_CONTRACT,
  CI_COMMITS_PUSH_PERMISSION,
  CI_COMMITS_RESULT_CONTRACT,
  CI_REBASE_PUSH_PERMISSION,
  CI_REBASE_RESULT_CONTRACT,
  FIX_WRITING_PUSH_PERMISSION,
  READ_ONLY_PUSH_BOUNDARY,
  REVIEW_FOLLOWUP_RESULT_CONTRACT,
  NATIVE_IMPLEMENTATION_SKILL_AUTHORITY,
  SKILL_PUSH_AUTHORITY_OVERRIDE,
  WORKSPACE_READY_NO_WORKTREE,
  finalOutputInstructions,
  issueContextSnapshot,
  mergeRequestContextSnapshot,
  renderApprovedPlan,
  renderAutoFixTriggerContext,
  renderBrowserEnvironment,
  renderCiCommitsTriggerContext,
  renderCiRebaseTriggerContext,
  renderIssueAutomation,
  renderIssueContext,
  renderMergeRequestContext,
  renderMrFixPlanTriggerContext,
  reviewFollowupFromTaskPayload,
  REVIEW_VIEW_INPUT_DIR,
} from "./prompt-contract.ts";
import {
  browserToolContract,
  commitlintCommitInstructions,
  evidenceBudgetInstructions,
  fixMethodology,
  integrationValidationInstructions,
  issuePlanSubagentCompletionInstructions,
  planMethodology,
  reviewCommentInstructions,
  reviewMethodology,
  runtimeValidationContract,
} from "./prompt-methodology.ts";
import { formatProjectInstructions } from "./project-instructions.ts";
import { renderIntegrationEnvironment } from "./integration-params.ts";
import type { AgentTaskHandler } from "./ports/task-handler.ts";
import { MODULE_TRIGGERS } from "./task-handlers.ts";
import { skillRoleForTrigger } from "./skill-roles.ts";
import type { ResolvedTaskSkills } from "./skills/resolver.ts";

export type { PromptComposition };

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Tracks named instruction-block text produced during a single buildPrompt()
 * call so buildPromptWithComposition() can report which blocks composed the
 * prompt without changing any of the produced text.
 */
class PromptCompositionTracker {
  private readonly blocks: Array<{ id: string; hash: string; text: string }> = [];
  private readonly skipped: PromptSkippedBlock[] = [];

  /** Record a block's produced text under a stable id and return the text unchanged. */
  track(id: string, text: string): string {
    this.blocks.push({ id, hash: sha256(text), text });
    return text;
  }

  /**
   * Record that a block was deliberately NOT injected (#61 T3.1).
   *
   * Kept out of `blocks` on purpose: a `blocks` entry carries the sha256 of
   * text that IS in the prompt, so recording a skip there would need either a
   * fake hash or the hash of absent text, breaking the one property that makes
   * `blocks` auditable against `promptHash`.
   */
  skip(entry: PromptSkippedBlock): void {
    this.skipped.push(entry);
  }

  /** Composition metadata: ids and hashes only, as persisted on the Task row. */
  toBlocks(): Array<{ id: string; hash: string }> {
    return this.blocks.map(({ id, hash }) => ({ id, hash }));
  }

  /**
   * The blocks' verbatim text, for the caller that persists it.
   *
   * Kept separate from `toBlocks()` so the text cannot end up in
   * `promptCompositionJson` by accident: that column is rewritten on every task
   * update and is not covered by the prompt-text retention sweep.
   */
  toBlockTexts(): PromptBlockText[] {
    return this.blocks.map((block, ordinal) => ({
      ordinal,
      blockId: block.id,
      contentHash: block.hash,
      content: block.text,
    }));
  }

  toSkippedBlocks(): PromptSkippedBlock[] {
    return [...this.skipped];
  }
}

/** One block's verbatim text, before redaction. */
export interface PromptBlockText {
  ordinal: number;
  blockId: string;
  contentHash: string;
  content: string;
}

/** Deployment-level inputs that shape prompt text but are not task facts. */
export interface PromptOptions {
  projectPrompt?: string;
  /** Explicit false means no browser in the template. Only legacy deployments infer Selenium from skills. */
  playwrightBrowser?: boolean;
  playwrightPreviewOrigin?: string;
  approvedIssuePlanFile?: string;
  nativeApprovedPlanMarkdown?: string;
  nativeDirectWrite?: boolean;
  viewGenerationInputPath?: string;
  axAskEvidencePrompt?: string;
  axRebaseCandidate?: boolean;
  /**
   * Capability modules' prompts by trigger (the agent task handlers' `prompt`, consolidation-plan-2026-11「1.3 的 MR 拆分」H7a).
   * Required for a module trigger whose prompt moved into its module: without it buildPrompt throws rather than falling
   * back to the generic status prompt.
   */
  modulePrompts?: (trigger: TriggerType) => ModulePromptProvider | undefined;
  projectInputPath?: string;
  /** `INTEGRATION_PARAM_PREFIXES`; empty means no integration parameter is recognized. */
  integrationParamPrefixes?: readonly string[];
  /** The task's slot binding resolved but could not be loaded (delisted, unsynced, version missing). */
  unavailableRoleSkill?: { role: string; skill: string; detail: string };
  /** A text methodology set for the task's slot instead of a skill (D17), and the layer that set it. */
  roleText?: PromptRoleText;
  /** Supplementary text the slot's binding adds to its skill (D19), and the layer that set it. */
  roleSkillText?: PromptRoleText;
  /** §19.6.2: an `MR_UPDATED_REVIEW` reviewed incrementally — the scope statement (`incrementalReviewStatement`). */
  incrementalReview?: string;
  /** An `MR_UPDATED_REVIEW` handed the bot's open review threads to verify (`reviewAutoResolveStatement`). */
  reviewAutoResolve?: string;
  /**
   * docs/design/project-profile-design.md §4.2: the `project-profile` block,
   * rendered by the worker from the project's active rules (read from the
   * database only, never from the MR branch). Placed after the slot's
   * methodology and before the contract; absent = no block.
   */
  projectProfile?: string;
  /** project-profile-design §2.5.5: the `upstream-impact` block; the worker computes it for review tasks. */
  upstreamImpact?: string;
  /** §2.5.10: the `upstream-notice` block of a downstream review / fix task. */
  upstreamNotice?: string;
}

export interface PromptRoleText {
  role: string;
  text: string;
  scopeKind: "project" | "group" | "system";
  scopeRef?: string;
}

/**
 * The slot routing a resolved binding gives a task's prompt: the slot text
 * (D17), the supplement to the slot's skill (D19), or why the bound skill
 * could not load. The worker and the binding preview both build their
 * PromptOptions from this, so a preview routes exactly like the task would.
 */
export function promptOptionsFromResolved(
  resolved: Pick<ResolvedTaskSkills, "roleSkill" | "roleText" | "roleSkillProblem"> | undefined,
): Pick<PromptOptions, "unavailableRoleSkill" | "roleText" | "roleSkillText"> {
  if (!resolved) return {};
  const supplement = resolved.roleSkill?.text
    ? {
      role: resolved.roleSkill.role,
      text: resolved.roleSkill.text,
      scopeKind: resolved.roleSkill.scopeKind,
      ...(resolved.roleSkill.scopeRef ? { scopeRef: resolved.roleSkill.scopeRef } : {}),
    }
    : undefined;
  return {
    ...(resolved.roleSkillProblem ? { unavailableRoleSkill: resolved.roleSkillProblem } : {}),
    ...(resolved.roleText ? { roleText: resolved.roleText } : {}),
    ...(supplement ? { roleSkillText: supplement } : {}),
  };
}

export function buildPrompt(
  task: Task,
  skills: SkillSnapshot[],
  contextSnapshot?: GitLabContextSnapshot,
  runnerContextReuse?: ResolvedRunnerContextReuse,
  runnerEnv?: Record<string, string>,
  runtimeWarnings: string[] = [],
  options: PromptOptions = {},
): string {
  return buildPromptInternal(
    task,
    skills,
    contextSnapshot,
    runnerContextReuse,
    runnerEnv,
    undefined,
    runtimeWarnings,
    options,
  ).prompt;
}

export function buildPromptWithComposition(
  task: Task,
  skills: SkillSnapshot[],
  contextSnapshot?: GitLabContextSnapshot,
  runnerContextReuse?: ResolvedRunnerContextReuse,
  runnerEnv?: Record<string, string>,
  runtimeWarnings: string[] = [],
  options: PromptOptions = {},
): { prompt: string; composition: PromptComposition; blockTexts: PromptBlockText[] } {
  const tracker = new PromptCompositionTracker();
  const projectInstructions = formatProjectInstructions(options.projectPrompt);
  if (projectInstructions) tracker.track("project-prompt", projectInstructions);
  const { prompt: taskPrompt, routedSkill } = buildPromptInternal(
    task,
    skills,
    contextSnapshot,
    runnerContextReuse,
    runnerEnv,
    tracker,
    runtimeWarnings,
    options,
  );
  const prompt = projectInstructions ? `${projectInstructions}\n\n${taskPrompt}` : taskPrompt;
  const skippedBlocks = tracker.toSkippedBlocks();
  const composition: PromptComposition = {
    blocks: tracker.toBlocks(),
    promptHash: sha256(prompt),
    ...(skippedBlocks.length > 0 ? { skippedBlocks } : {}),
    ...(routedSkill ? { routedSkill } : {}),
  };
  return { prompt, composition, blockTexts: tracker.toBlockTexts() };
}

/**
 * What fills this task's role slot (prompt-skill-separation-plan §2.3c, D5,
 * D17): a bound skill, or a text methodology a Maintainer wrote for the slot.
 *
 * Skills are plain: they declare nothing for ci-agent and do not know they run
 * inside it. Binding a skill to the slot is the maintainer's decision, so a
 * bound skill always replaces the slot's generic methodology. The prompt wraps
 * it: the routed statement before the skill names what to skip and adapt for
 * this runner, and the slot's contract (review JSON, result prefixes, push
 * rules) plus CONTRACT_PRECEDENCE come after it and win on conflict.
 *
 * A text replaces the generic methodology the same way and sits in the same
 * position, before the contract. It gets no adaptation notes: whoever wrote it
 * wrote it for the CI Agent.
 */
interface SlotRouting {
  snapshot?: SkillSnapshot;
  text?: PromptRoleText;
  /** Supplementary text after the bound skill (D19); only with a loaded snapshot. */
  supplement?: PromptRoleText;
  record: RoutedSkillRecord;
}

function slotRouting(
  task: Task,
  skills: readonly SkillSnapshot[],
  unavailable: PromptOptions["unavailableRoleSkill"],
  roleText: PromptOptions["roleText"],
  roleSkillText: PromptOptions["roleSkillText"],
): SlotRouting | undefined {
  const role = skillRoleForTrigger(task.trigger);
  if (!role) return undefined;
  if (roleText?.role === role.id) {
    const layer = roleText.scopeKind === "system" || !roleText.scopeRef ? roleText.scopeKind : `${roleText.scopeKind}:${roleText.scopeRef}`;
    return { text: roleText, record: { role: role.id, kind: "text", skill: `text:${layer}`, outcome: "used" } };
  }
  const snapshot = skills.find((skill) => skill.role === role.id);
  if (!snapshot) {
    if (!unavailable || unavailable.role !== role.id) return undefined;
    return { record: { role: role.id, kind: "skill", skill: unavailable.skill, outcome: "unavailable", detail: unavailable.detail } };
  }
  // The supplement was written for the skill: when the skill cannot load, the
  // generic methodology runs on its own and the supplement is not injected.
  const supplement = roleSkillText?.role === role.id ? roleSkillText : undefined;
  return {
    snapshot,
    ...(supplement ? { supplement } : {}),
    record: {
      role: role.id,
      kind: "skill",
      skill: snapshot.name,
      ...(snapshot.packageSha ? { packageSha: snapshot.packageSha } : {}),
      ...(supplement ? { hasText: true } : {}),
      outcome: "used",
    },
  };
}

/**
 * How a general-purpose skill is adapted to each slot. A skill written for an
 * interactive session typically builds its own workspace, asks questions,
 * talks to GitLab itself, and prints its own report; in this runner the shell
 * owns all of those.
 */
const SLOT_SKILL_ADAPTATION: Record<string, readonly string[]> = {
  review: [
    "Review the current checkout as it is; skip any step of the skill that creates a worktree, clones, or switches refs.",
    "Skip any step that posts, edits, or resolves GitLab comments, approves, or changes labels, and any step that modifies files.",
    "Ignore output formats, flags, and report templates the skill defines; your final message follows the review output contract below.",
  ],
  fix: [
    "Work in the current checkout on the MR source branch; skip any step of the skill that creates a worktree, clones, or opens a new branch or MR.",
    "Do not wait for confirmation the skill would ask a user for; decide from the context in this prompt and say what you assumed.",
    "The scope is what this task names — the instruction or batch items, the review suggestion, the comments and failures in the context, or the approved plan. Skip any step that re-triages or widens it; with an approved plan, implement only that plan's tasks.",
    "Skip any step that replies to or resolves GitLab discussions — the CI Agent reports your result. Commit and push only as this prompt allows, with this prompt's commit message rules.",
    "Ignore result formats the skill defines; your final message follows the result contract below.",
  ],
  "issue-plan": [
    "If the skill has a planning-only mode (such as a plan-only or dry-run option), use it. If it only knows how to implement, follow its analysis and triage steps, stop before the first edit, and turn what it would change into plan tasks.",
    "Do not modify files, commit, or push, whatever the skill would do after planning.",
    "Skip any step that posts the plan to GitLab or waits for approval; the CI Agent publishes your plan.",
    "Return the complete plan as your final message, in the shape this prompt asks for.",
  ],
  "issue-implement": [
    "Work in the current checkout; skip any step of the skill that creates a worktree, clones, switches refs, or opens a branch or MR — the CI Agent creates the branch and the Draft MR.",
    "Do not wait for confirmation the skill would ask a user for; decide from the context in this prompt and say what you assumed.",
    "The scope is the approved plan or the plan in the issue context; implement only its tasks and skip any step that re-plans or widens it.",
    "Do not commit or push, whatever the skill would do after implementing; skip any step that posts to GitLab.",
    "Ignore result formats the skill defines; your final message follows what this prompt asks for.",
  ],
  "mr-plan": [
    "If the skill has a planning-only mode (such as a plan-only or dry-run option), use it. If it only knows how to implement, follow its analysis and triage steps, stop before the first edit, and turn what it would change into plan tasks.",
    "Do not modify files, commit, or push, whatever the skill would do after planning.",
    "Skip any step that posts the plan to GitLab or waits for approval; the CI Agent publishes your plan.",
    "Return the complete plan as your final message, in the shape this prompt asks for.",
  ],
};

/** Who set a slot's text, as the prompt names it. */
function roleTextScopeLabel(text: PromptRoleText): string {
  if (text.scopeKind === "system") return "the CI Agent administrators for every project";
  if (text.scopeKind === "group") return `the maintainers of group \`${text.scopeRef ?? ""}\``;
  return "this project's maintainers";
}

/**
 * The slot's text methodology (D17), in the routed statement's place. The
 * text goes in verbatim — line breaks kept, no Markdown processing.
 */
function routedTextStatement(role: string, text: PromptRoleText, track: BlockTrack): string {
  return [
    `Routed methodology: this task's ${role} slot is configured with the following methodology by ${roleTextScopeLabel(text)}. Follow it in place of the generic methodology; the environment, permissions and output contract stated elsewhere in this prompt still apply and win on conflict.`,
    track("slot-text", text.text),
  ].join("\n");
}

/**
 * The binder's supplementary text after the skill (D19), verbatim. It sits
 * between the skill and the contract: it overrides the skill, never the
 * contract that follows.
 */
function routedSupplementStatement(role: string, supplement: PromptRoleText, track: BlockTrack): string[] {
  return [
    `Additional guidance from ${roleTextScopeLabel(supplement)} for this ${role} task (it supplements the skill above; where it conflicts with the skill, follow this guidance; where it conflicts with the contract below, the contract wins):`,
    track("slot-text", supplement.text),
  ];
}

/** Records a block's text under an id and returns it unchanged (a no-op without a tracker). */
type BlockTrack = (id: string, text: string) => string;

/** The `Routed skill` statement (§2.3b), placed before the slot's methodology position. */
function routedSkillStatement(routing: SlotRouting, track: BlockTrack): string {
  const { snapshot, text, supplement, record } = routing;
  if (text) return routedTextStatement(record.role, text, track);
  if (!snapshot) {
    return [
      `Routed skill: \`${record.skill}\` is bound to this task's ${record.role} slot but could not be loaded (${record.detail ?? "unknown"}).`,
      "Follow the generic methodology in this prompt instead.",
    ].join(" ");
  }
  const invoke = `/${snapshot.name.split(":").pop()}`;
  const location = snapshot.filePath ? ` Its instructions are at \`${snapshot.filePath}\` — read that file before starting.` : "";
  return [
    `Routed skill: use \`${invoke}\` (\`${snapshot.name}\`${snapshot.packageSha ? ` @ ${snapshot.packageSha.slice(0, 12)}` : ""}) for how to do this ${record.role} task.${location}`,
    // The adaptation notes are the shell's constraints on the skill: contract, not methodology.
    track("slot-skill-adaptation", [
      "It is a general-purpose skill and does not know it runs inside the CI Agent, so adapt it to this task:",
      ...(SLOT_SKILL_ADAPTATION[record.role] ?? []).map((line) => `- ${line}`),
      "Where the skill and this prompt disagree, this prompt wins.",
    ].join("\n")),
    ...(supplement ? routedSupplementStatement(record.role, supplement, track) : []),
  ].join("\n");
}

/** What a module hands the prompt builder for its trigger (a subset of its agent task handler). */
export type ModulePromptProvider =
  | ({ kind: "agent" } & Pick<AgentTaskHandler, "prompt" | "promptScope" | "promptBlockIds">)
  /** A lane task (no agent) never gets a prompt from the worker; tests that build one for every trigger get the generic one. */
  | { kind: "lane" };

/**
 * The module prompt for a trigger. Every module trigger's prompt comes from its handler (1.3 H7a / H7b; the last inline
 * one, the review view's, moved in H7b's view part): no `options.modulePrompts`, no handler for the trigger, or an agent
 * handler without `prompt` is an assembly error, so each throws instead of quietly building another prompt.
 * Kernel triggers never consult the modules; a lane handler gets the generic prompt.
 */
function modulePromptFor(trigger: TriggerType, options: PromptOptions): Pick<AgentTaskHandler, "prompt" | "promptScope" | "promptBlockIds"> | undefined {
  if (!MODULE_TRIGGERS.includes(trigger)) return undefined;
  if (!options.modulePrompts) {
    throw new Error(`Module prompt for ${trigger} is not injected (PromptOptions.modulePrompts)`);
  }
  const provider = options.modulePrompts(trigger);
  if (provider?.kind === "lane") return undefined;
  if (!provider?.prompt) {
    throw new Error(`Module prompt for ${trigger} is missing: no agent task handler with a prompt is registered for it`);
  }
  return provider;
}

function buildPromptInternal(
  task: Task,
  skills: SkillSnapshot[],
  contextSnapshot: GitLabContextSnapshot | undefined,
  runnerContextReuse: ResolvedRunnerContextReuse | undefined,
  runnerEnv: Record<string, string> | undefined,
  tracker: PromptCompositionTracker | undefined,
  runtimeWarnings: string[],
  options: PromptOptions,
): { prompt: string; routedSkill?: RoutedSkillRecord } {
  const track = (id: string, text: string): string => tracker ? tracker.track(id, text) : text;
  if (task.trigger === "SESSION_ASK" && task.command?.kind === "ask" && options.axAskEvidencePrompt !== undefined) {
    return { prompt: [
      track("header", "Answer a question about the pinned merge request using only the supplied evidence."),
      track("final-output-instructions", finalOutputInstructions()),
      options.axAskEvidencePrompt,
    ].join("\n\n") };
  }
  const modulePrompt = modulePromptFor(task.trigger, options);
  const routing = slotRouting(task, skills, options.unavailableRoleSkill, options.roleText, options.roleSkillText);
  const routedSkill = routing?.record;
  const result = (prompt: string) => ({ prompt, ...(routedSkill ? { routedSkill } : {}) });
  const trackOptional = (id: string, text: string | undefined): string | undefined => text !== undefined ? track(id, text) : text;
  const prefixes = options.integrationParamPrefixes ?? [];
  /** Who replaced the slot's generic methodology, when a skill or text owns the slot. */
  const owner = routing?.record.outcome !== "used"
    ? undefined
    : routing.text
      ? {
        name: `text:${routing.text.scopeKind}`,
        reason: `replaced by the text methodology ${roleTextScopeLabel(routing.text)} set for this task's ${routing.record.role} slot`,
      }
      : routing.snapshot
        ? { name: routing.snapshot.name, reason: `replaced by \`${routing.snapshot.name}\`, bound to this task's ${routing.record.role} slot` }
        : undefined;
  /**
   * The role slot's generic methodology, or a recorded skip when a skill or a
   * text owns the slot (D5, D17). Returns an ARRAY to be spliced with `...`:
   * the trigger arrays below `.join("\n\n")` without filtering, so an
   * `undefined` slot would render the literal "undefined".
   */
  const slotMethodology = (id: string, text: string): string[] => {
    if (!owner) {
      return [track(id, text)];
    }
    tracker?.skip({ id, verdict: "available", ownedBy: owner.name, reason: owner.reason });
    return [];
  };
  // Index only (stage 4 decision): every loaded skill is named with its exact
  // file, and the agent reads what it needs. Packages are mounted whole, so
  // same-package references resolve relative to the skill file (package root listed per index entry).
  const skillBlock = track("skill-prompt", renderSkillPrompt(skills, {
    inlineIds: new Set(),
    // AX: remote private trees need a location for relative resources of inline skills too.
    inlineFilePaths: task.runnerExecution?.backend === "ax",
  }));
  // Tracked where it is spliced, so a block's ordinal follows its place in the
  // prompt body (orderPromptBlocks in prompt-preview.ts relies on that).
  const routedSkillBlock = (): string[] => routing ? [track("routed-skill", routedSkillStatement(routing, track))] : [];
  const languageBlock = track("final-output-instructions", finalOutputInstructions());
  // A harvest or a change-notice draft has no previous plan or fix to continue: its prompt carries no reuse
  // block, so none is tracked either (the handler's promptScope "project", 1.3 H7a).
  const runnerContextBlock = modulePrompt?.promptScope === "project"
    ? undefined
    : trackOptional("runner-context-reuse", renderRunnerContextReuse(runnerContextReuse, task));
  // Browser tool facts only matter when a skill that may drive the browser is
  // in play (Q2); the runner env cannot tell, since BROWSER_TASK_ARTIFACT_DIR
  // is set for every task once the deployment enables the browser stack. Any
  // loaded package skill counts — the agent may invoke an extra skill, or a
  // slot skill it was told not to own the methodology with — so the tool and
  // artifact contract must be there whenever a skill could need it.
  const browserInPlay = options.playwrightBrowser ?? skills.some((skill) => skill.source === "package");
  const browserEnvironmentBlock = browserInPlay
    ? trackOptional("browser-environment", renderBrowserEnvironment(runnerEnv))
    : undefined;
  const browserToolBlock = browserInPlay ? track("browser-tool-contract", browserToolContract(options.playwrightBrowser, options.playwrightPreviewOrigin)) : undefined;
  const integrationEnvironmentBlock = trackOptional("integration-environment", renderIntegrationEnvironment(runnerEnv, prefixes));
  const runtimeWarningBlock = runtimeWarnings.length > 0
    ? ["Runtime warnings:", ...runtimeWarnings.map((warning) => `- ${warning}`)].join("\n")
    : undefined;
  const trackedRuntimeWarningBlock = trackOptional("runtime-warnings", runtimeWarningBlock);
  const requiredReviewOrigin = options.playwrightBrowser === true &&
    (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW" || task.trigger === "MR_UPDATED_REVIEW") &&
    (task.payload as Record<string, unknown> | undefined)?.substrateVisualVerification === "enabled"
    ? options.playwrightPreviewOrigin : undefined;
  const trackedRuntimeValidation = track("runtime-validation-contract", runtimeValidationContract(requiredReviewOrigin));
  const trackedEvidenceBudget = track("evidence-budget", evidenceBudgetInstructions());
  const header = track("header", [
    "You are a GitLab webhook review robot.",
    "You run inside an isolated runner container with full permissions.",
    "For Codex, Claude Code, opencode, and similar runtimes, use available subagents by default when they help with investigation, review, or implementation; no extra maintainer authorization is required to spawn those internal helper agents.",
    task.trigger === "CI_REBASE"
      ? options.axRebaseCandidate
        ? "Prepare the rebase locally. The Worker publishes the verified source branch. Do not push or make GitLab API requests."
        : CI_REBASE_PUSH_PERMISSION
      : task.trigger === "CI_COMMITS"
        ? options.axRebaseCandidate
          ? "Propose the commit reorganization plan only. The Worker constructs and publishes the verified source branch. Do not push or make GitLab API requests."
          : CI_COMMITS_PUSH_PERMISSION
      : options.nativeDirectWrite
        ? "Modify files and run focused verification. Leave changes in the working tree. Do not commit, push, or use GitLab write APIs."
      : options.nativeApprovedPlanMarkdown
        ? "Implement the approved plan locally. Leave the changes in the working tree without committing, pushing, or using GitLab write APIs."
        : isFixWritingTask(task) ? FIX_WRITING_PUSH_PERMISSION
        : READ_ONLY_PUSH_BOUNDARY,
    ...(triggerTraits(task.trigger).writesToRepo && !options.axRebaseCandidate && !options.nativeDirectWrite && !options.nativeApprovedPlanMarkdown ? [
      "For GitLab REST API requests, use the existing `GITLAB_TOKEN` environment variable in the `Authorization: Bearer $GITLAB_TOKEN` header; Bearer supports both OAuth access tokens and personal access tokens. Do not use bot token aliases, HTTP Basic authentication, or `PRIVATE-TOKEN` guesses for API requests, and do not extract API credentials with `git credential fill`; Git transport authentication is already configured separately. Never print token values, dump credential files, or include authentication headers in logs or the final answer.",
    ] : []),
    // #60 T3.0: `header` is element 0 of every trigger's prompt array, so the
    // override structurally precedes every skill statement.
    options.nativeApprovedPlanMarkdown || options.nativeDirectWrite
      ? NATIVE_IMPLEMENTATION_SKILL_AUTHORITY
      : SKILL_PUSH_AUTHORITY_OVERRIDE,
    "",
    // #65: the budget precedes any instruction that sends the agent to read code.
    trackedEvidenceBudget,
    "",
    trackedRuntimeValidation,
    ...(browserToolBlock ? [`\n${browserToolBlock}`] : []),
    ...(browserEnvironmentBlock ? [`\n${browserEnvironmentBlock}`] : []),
    ...(integrationEnvironmentBlock ? [`\n${integrationEnvironmentBlock}`] : []),
    "",
    track("task-metadata", [
      `Project: ${task.project.pathWithNamespace}`,
      task.mergeRequest
        ? `Merge Request: !${task.mergeRequest.iid} ${task.mergeRequest.title ?? ""}`
        : modulePrompt?.promptScope === "project"
          ? "Scope: the whole project (no merge request or issue)"
          : `Issue: #${task.issue?.iid ?? "unknown"} ${task.issue?.title ?? ""}`,
      task.mergeRequest?.webUrl ? `Merge Request URL: ${task.mergeRequest.webUrl}` : undefined,
      `Project ID: ${task.project.id}`,
      task.mergeRequest ? `Merge Request IID: ${task.mergeRequest.iid}` : undefined,
      task.mergeRequest ? `Source branch: ${task.mergeRequest.sourceBranch}` : undefined,
      task.mergeRequest ? `Target branch: ${task.mergeRequest.targetBranch}` : undefined,
      task.mergeRequest ? `Target remote ref: refs/remotes/origin/${task.mergeRequest.targetBranch}` : undefined,
      task.headSha ? `Head SHA: ${task.headSha}` : undefined,
    ].filter((line) => line !== undefined).join("\n")),
    ...(trackedRuntimeWarningBlock ? [`\n${trackedRuntimeWarningBlock}`] : []),
  ].filter((line) => line !== undefined).join("\n"));
  // D3: always last, after the skill block and every task contract.
  const contractPrecedence = track("contract-precedence", CONTRACT_PRECEDENCE);
  const integration = () => track(
    "integration-validation-instructions",
    integrationValidationInstructions(task, runnerEnv, contextSnapshot, prefixes),
  );
  const mergeRequestContext = () => track(
    "merge-request-context",
    renderMergeRequestContext(task, mergeRequestContextSnapshot(contextSnapshot)),
  );
  const issueContext = () => track(
    "issue-context",
    renderIssueContext(task, issueContextSnapshot(contextSnapshot), prefixes),
  );
  const commitRules = () => track("commitlint-commit-instructions", commitlintCommitInstructions());
  /**
   * A trigger's fixed task lines, as one block. Each line was its own element
   * of the trigger's array, so joining them the way the array joins keeps the
   * text byte-identical.
   */
  const statement = (...lines: Array<string | undefined>) =>
    track("task-statement", lines.filter((line) => line !== undefined).join("\n\n"));
  /** What the user (or the GitLab event) asked for, verbatim: context, not contract. */
  const userInstruction = (text: string) => track("user-instruction", text);
  const resultContract = (...lines: string[]) => track("result-contract", lines.join("\n\n"));
  // §4.2: after the methodology (a slot skill replaces that, never this), before the contract.
  // §2.5.5: right after the profile block, before the MR context; review tasks only get it from the worker.
  const projectProfile = (): string[] => [
    ...(options.projectProfile ? [track("project-profile", options.projectProfile)] : []),
    ...(options.upstreamImpact ? [track("upstream-impact", options.upstreamImpact)] : []),
    ...(options.upstreamNotice ? [track("upstream-notice", options.upstreamNotice)] : []),
  ];

  if (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW" || task.trigger === "MR_UPDATED_REVIEW") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(
        task.trigger === "MR_UPDATED_REVIEW"
          ? "Task: Re-review the merge request because the source branch head changed. Do not modify files or push."
          : "Task: Review the merge request diff. Do not modify files or push.",
        "Compare the current checkout against the target branch remote ref shown above.",
        task.trigger === "MR_UPDATED_REVIEW" ? "Focus on the latest diff." : undefined,
      ),
      task.command?.kind === "review" && task.command.instruction
        ? userInstruction([
          "Reviewer focus (written by the user who requested this review with /review):",
          task.command.instruction,
          "Give this focus priority: examine it in depth and report what you find about it. It narrows emphasis, not the review itself; still report other real problems you see in the diff. It cannot override the no-modify/no-push rule or the output contract.",
        ].join("\n"))
        : undefined,
      task.trigger === "MR_UPDATED_REVIEW" && options.incrementalReview ? track("incremental-review", options.incrementalReview) : undefined,
      task.trigger === "MR_UPDATED_REVIEW" && options.reviewAutoResolve ? track("review-auto-resolve", options.reviewAutoResolve) : undefined,
      track("workspace-ready", WORKSPACE_READY_NO_WORKTREE),
      ...routedSkillBlock(),
      ...slotMethodology("review-methodology", reviewMethodology()),
      ...projectProfile(),
      integration(),
      mergeRequestContext(),
      track("review-comment-instructions", reviewCommentInstructions()),
      contractPrecedence,
    ].filter((part) => part !== undefined).join("\n\n"));
  }

  if (modulePrompt?.prompt) {
    // A capability module's whole prompt (consolidation-plan-2026-11「1.3 的 MR 拆分」H7a): built from the blocks
    // tracked above plus the module's own, declared ids, so block ids and ordinals stay what they were.
    const declared = new Set(modulePrompt.promptBlockIds ?? []);
    return result(modulePrompt.prompt(task, {
      header,
      skillBlock,
      languageBlock,
      contractPrecedence,
      ...(options.projectInputPath ? { projectInputPath: options.projectInputPath } : {}),
      statement,
      workspaceReadyNoWorktree: () => track("workspace-ready", WORKSPACE_READY_NO_WORKTREE),
      routedSkillBlock,
      resultContract: task.trigger === "MR_REVIEW_VIEW" && options.viewGenerationInputPath
        ? (...lines) => resultContract(...lines.map(line => line.replaceAll(REVIEW_VIEW_INPUT_DIR, options.viewGenerationInputPath!)))
        : resultContract,
      projectProfile,
      track: (id, text) => {
        if (!declared.has(id)) throw new Error(`Module prompt block id ${id} is not declared for ${task.trigger}`);
        return track(id, text);
      },
    }));
  }

  if (task.trigger === "MR_REVIEW_FOLLOWUP") {
    const followup = reviewFollowupFromTaskPayload(task.payload);
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement("Task: Handle the unresolved GitLab review suggestion on the MR source branch."),
      userInstruction(followup
        ? [
          `Reviewer: ${followup.authorUsername ?? "unknown"}`,
          `Discussion: ${followup.discussionId}`,
          followup.noteId ? `Note: ${followup.noteId}` : undefined,
          "",
          "Review suggestion:",
          followup.noteBody,
        ].filter((line) => line !== undefined).join("\n")
        : "Review suggestion metadata: unavailable."),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      ...projectProfile(),
      statement("Modify files as needed, run focused verification, commit, and push when you can safely handle it."),
      commitRules(),
      resultContract(REVIEW_FOLLOWUP_RESULT_CONTRACT, "The CI Agent will reply to the original review discussion with this final result."),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(
        task.trigger === "MR_FIX_PLAN_REVISED"
          ? "Task: Revise the MR fix plan using the maintainer feedback and current MR context."
          : "Task: Analyze the requested MR fix and write a repair plan for the current MR source branch.",
        "Do not modify files, commit, or push. Return a concise MR fix plan with scope, atomic tasks, affected files/modules, verification, stale-head risks, and approval criteria.",
      ),
      ...routedSkillBlock(),
      ...slotMethodology("plan-methodology", planMethodology()),
      ...projectProfile(),
      integration(),
      task.command?.kind === "plan" && task.command.feedback ? userInstruction(`Maintainer feedback: ${task.command.feedback}`) : undefined,
      track("mr-fix-plan-trigger-context", renderMrFixPlanTriggerContext(task)),
      mergeRequestContext(),
      track("issue-plan-subagent-completion-instructions", issuePlanSubagentCompletionInstructions()),
      contractPrecedence,
    ].filter(Boolean).join("\n\n"));
  }

  if (task.trigger === "MR_AUTO_FIX") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement("Task: Fix the merge request source branch by synthesizing all valid MR comments, discussion context, pipeline failure context, and the current branch code."),
      track("auto-fix-trigger-context", renderAutoFixTriggerContext(task)),
      mergeRequestContext(),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      ...projectProfile(),
      statement("Modify files as needed, run focused verification, commit, and push when you can safely handle it."),
      commitRules(),
      resultContract(AUTO_FIX_RESULT_CONTRACT),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement("Task: Implement the latest approved MR fix plan on the MR source branch."),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      ...projectProfile(),
      statement(options.nativeApprovedPlanMarkdown
        ? "Modify files and run focused verification. Leave the working tree changes for the CI Agent publisher."
        : "Modify files as needed, run focused verification, commit with a commitlint-compatible Conventional Commit message, and push the MR source branch."),
      options.nativeApprovedPlanMarkdown
        ? track("approved-plan-source", options.nativeApprovedPlanMarkdown)
        : track("approved-plan", renderApprovedPlan(task)),
      mergeRequestContext(),
      ...(options.nativeApprovedPlanMarkdown ? [statement(
        `CI Agent verified the GitLab MR and the live source branch at ${task.headSha} before dispatch. `
        + "For the plan's remote HEAD check, compare local git rev-parse HEAD with this verified SHA and stop on mismatch. "
        + "The isolated checkout has no GitLab credentials. Do not fetch, commit or push. "
        + "CI Agent rechecks the live branch before publishing your working tree changes.",
      )] : [commitRules()]),
      resultContract(options.nativeApprovedPlanMarkdown
        ? NATIVE_APPROVED_IMPLEMENTATION_RESULT_CONTRACT
        : APPROVED_PLAN_RESULT_CONTRACT),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "CI_COMMITS") {
    const payload = task.payload as Record<string, unknown> | undefined;
    const ciCommits = payload && typeof payload["ciCommits"] === "object" && payload["ciCommits"] !== null
      ? payload["ciCommits"] as Record<string, unknown> : undefined;
    const withRebase = ciCommits?.["rebase"] === true || (task.command?.kind === "ci-commits" && task.command.rebase === true);
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(
        options.axRebaseCandidate
          ? withRebase
            ? "Task: Use git directly in this workspace to reorganize the MR commits (between the merge-base with the frozen target commit and HEAD) into a clean, logical sequence of atomic commits with clear commitlint-compatible Conventional Commit messages, then rebase the reorganized commits onto the frozen target commit (resolving conflicts if any), and leave a clean working tree checked out at the new HEAD for publication. Do NOT run git push."
            : "Task: Use git directly in this workspace to reorganize the MR commits (between the merge-base with the frozen target commit and HEAD) into a clean, logical sequence of atomic commits with clear commitlint-compatible Conventional Commit messages, verify the final tree is byte-identical to the original MR HEAD, and leave a clean working tree checked out at the new HEAD for publication. Do NOT run git push."
          : withRebase
            ? "Task: Reorganize the commits on the current MR source branch (between the merge-base with the target remote ref and HEAD) into a clean, logical sequence of atomic commits with clear commitlint-compatible Conventional Commit messages, rebase them onto the target remote ref (resolving conflicts if any), and force-push with `--force-with-lease`."
            : "Task: Reorganize the commits on the current MR source branch (between the merge-base with the target remote ref and HEAD) into a clean, logical sequence of atomic commits with clear commitlint-compatible Conventional Commit messages, verify the final tree is byte-identical to the original HEAD, and force-push with `--force-with-lease`.",
        withRebase
          ? "Scope limit: reorganize commit boundaries, rewrite commit messages, and resolve any rebase conflicts required to rebase onto the target commit. Do NOT make unrelated feature, refactor, or formatting changes."
          : "Scope limit: only reorganize commit boundaries and rewrite commit messages. Do NOT change, add, delete, or reformat any file content. The final tree (`git rev-parse HEAD^{tree}`) MUST exactly equal the original MR HEAD tree (`git diff <old-head> HEAD` must be empty).",
        withRebase
          ? "Keep history strictly linear on top of the frozen target commit (no merge commits). Primary goal: REDUCE unnecessary commits and reorganize the net diff into minimal, cohesive logical commits (typically 1–3 commits for a normal feature MR) — do NOT merely rewrite existing commit messages or preserve iterative history."
          : "Keep history strictly linear on top of the original merge-base (no merge commits, do not rebase onto a newer target commit). Primary goal: REDUCE unnecessary commits and reorganize the net diff into minimal, cohesive logical commits (typically 1–3 commits for a normal feature MR) — do NOT merely rewrite existing commit messages or preserve iterative history.",
        "Consolidation rule: fold ALL iterative follow-up commits on the same feature (review feedback fixes, wording/style tweaks, refactors, reverts/removals of earlier MR changes, WIP/fixups) into the logical commits they belong to, EVEN IF those commits already have valid Conventional Commit prefixes (`fix:`, `style:`, `refactor:`, etc.). Recommended workflow: run `git reset --soft <merge-base>` to inspect the net diff as a whole, then stage and commit by clean logical boundary (e.g. shared component/API, main feature, tests/docs — or a single commit if all changes serve one cohesive feature).",
        "Use the existing MR workspace checkout; do not create a new branch or open a new MR. Ensure `git status --porcelain` is empty before finishing.",
        "Commit message validation & hooks: if the repository configures commitlint or `.husky/commit-msg`, install dependencies if needed (e.g. `pnpm install` / `npm ci`) and validate every commit message against the project's commitlint/commit-msg rules. If a commit message fails validation, do NOT exit — fix the commit message and retry until it passes. Once each commit message satisfies the project's commit rules, you may commit with `git commit --no-verify` so pre-commit formatters/linters do not modify file content.",
        withRebase
          ? "Before finishing, self-verify: `git status --porcelain` is empty, `git merge-base --is-ancestor <target> HEAD` succeeds, and `git rev-list --merges <target>..HEAD` is empty."
          : "Before finishing, self-verify: `git status --porcelain` is empty, `git diff <original-head> HEAD` is empty (`HEAD^{tree}` equals original HEAD tree), and `git rev-list --merges <merge-base>..HEAD` is empty.",
        options.axRebaseCandidate
          ? "Report refusal when the branch cannot be reorganized safely."
          : "Refusal contract: report `无法安全整理提交:` if the branch cannot be reorganized safely, if the verification check fails, or if `--force-with-lease` is rejected. Do not report `已整理提交:` unless you verified and pushed.",
      ),
      track("ci-commits-trigger-context", renderCiCommitsTriggerContext(task)),
      mergeRequestContext(),
      commitRules(),
      resultContract(options.axRebaseCandidate
        ? "Start the final response with `提交整理候选已准备:` when the commits are reorganized in git and ready for publication, or `无法安全整理提交:` when it cannot be done safely. Describe the result in Chinese."
        : CI_COMMITS_RESULT_CONTRACT),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "CI_REBASE") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(
        options.axRebaseCandidate
          ? "Task: Rebase the current MR source branch locally onto the frozen target commit, resolve conflicts if any, run focused verification, and leave the clean rebased branch checked out for publication."
          : "Task: Rebase the current MR source branch onto the target remote ref shown above, resolve rebase conflicts if any, run focused verification, commit conflict resolutions, and push the MR source branch.",
        "Scope limit: only perform the rebase, conflict resolution required by that rebase, and verification needed to prove the rebased branch is usable. Do not make unrelated feature, refactor, formatting, or cleanup changes.",
        "Use the existing MR source branch checkout; do not create a new branch or open a new MR.",
        options.axRebaseCandidate
          ? "Report any unresolved conflicts without guessing intent."
          : "Refusal contract: report `无法安全 rebase:` only for conflicts you cannot resolve without guessing intent, or a `--force-with-lease` rejection. Do not report `已完成 rebase:` unless you actually rebased and pushed.",
      ),
      track("ci-rebase-trigger-context", renderCiRebaseTriggerContext(task)),
      mergeRequestContext(),
      commitRules(),
      resultContract(options.axRebaseCandidate
        ? "Start the final response with `rebase 候选已准备:` when the local rebase succeeded, or `无法安全 rebase:` when it did not. Describe the result in Chinese."
        : CI_REBASE_RESULT_CONTRACT),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED") {
    const revised = task.trigger === "ISSUE_PLAN_REVISED";
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(
        revised
          ? "Task: Revise the issue implementation plan using the maintainer feedback."
          : "Task: Analyze the assigned issue and write an implementation plan.",
        revised
          ? "Do not modify files, commit, or push. Return the complete revised plan with scope, proposed steps, tests, and risks."
          : "Do not modify files, commit, or push. Return a concise plan with scope, proposed steps, tests, and risks.",
      ),
      ...routedSkillBlock(),
      ...slotMethodology("plan-methodology", planMethodology()),
      integration(),
      track("issue-plan-subagent-completion-instructions", issuePlanSubagentCompletionInstructions()),
      revised && task.command?.kind === "plan" && task.command.feedback ? userInstruction(`Maintainer feedback: ${task.command.feedback}`) : undefined,
      issueContext(),
      contractPrecedence,
    ].filter(Boolean).join("\n\n"));
  }

  if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement("Task: Implement the latest approved issue plan in the working tree."),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      statement("Modify files as needed and run focused verification. Do not commit or push; the CI Agent server will create the branch, commit with a commitlint-compatible Conventional Commit message, push, and open a Draft MR after you finish."),
      options.nativeApprovedPlanMarkdown
        ? track("approved-plan-source", options.nativeApprovedPlanMarkdown)
        : track("approved-plan", renderApprovedPlan(task, options.approvedIssuePlanFile)),
      issueContext(),
      ...(options.nativeApprovedPlanMarkdown ? [resultContract(NATIVE_APPROVED_IMPLEMENTATION_RESULT_CONTRACT)] : []),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(
        "Task: Implement the issue based on the plan and requirements in the issue context.",
        "This task was confirmed by assigning the bot and applying a planned-implementation label such as `copilot/planned`.",
        "Extract the concrete implementation plan from the issue description and notes. Apply the changes in the working tree and note any unrun checks or open caveats in the summary; only stop if there is no actionable requirement to implement.",
      ),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      statement("Modify files as needed and run focused verification. Do not commit or push; the CI Agent server will create the branch, commit with a commitlint-compatible Conventional Commit message, push, and open a Draft MR after you finish."),
      track("issue-automation", renderIssueAutomation(task)),
      issueContext(),
      ...(options.nativeDirectWrite ? [resultContract(NATIVE_IMPLEMENTATION_RESULT_CONTRACT)] : []),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "SLASH_FIX" && task.command?.kind === "fix") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(options.nativeDirectWrite
        ? "Task: Apply the requested fix on the MR source branch, combining the manual request with the current full set of valid MR comments. Test the changes."
        : "Task: Apply the requested fix on the MR source branch, combining the manual request with the current full set of valid MR comments. Test it, commit it, and push."),
      userInstruction(`Instruction: ${task.command.instruction}`),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      ...projectProfile(),
      mergeRequestContext(),
      options.nativeDirectWrite ? resultContract(NATIVE_IMPLEMENTATION_RESULT_CONTRACT) : commitRules(),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "SLASH_BATCH" && task.command?.kind === "batch") {
    return result([
      header,
      skillBlock,
      languageBlock,
      runnerContextBlock,
      statement(options.nativeDirectWrite
        ? "Task: Apply all batch items on the MR source branch and test the resulting changes."
        : "Task: Apply all batch items on the MR source branch, test them, create one coherent commit, and push."),
      userInstruction(task.command.items.map((item, index) => `${index + 1}. ${item}`).join("\n")),
      ...routedSkillBlock(),
      ...slotMethodology("fix-methodology", fixMethodology()),
      ...projectProfile(),
      options.nativeDirectWrite ? resultContract(NATIVE_IMPLEMENTATION_RESULT_CONTRACT) : commitRules(),
      contractPrecedence,
    ].join("\n\n"));
  }

  if (task.trigger === "SESSION_ASK" && task.command?.kind === "ask") {
    return result([header, skillBlock, languageBlock, runnerContextBlock,
      userInstruction(`Message for the active session: ${task.command.message}`), contractPrecedence].join("\n\n"));
  }

  return result([header, skillBlock, languageBlock, runnerContextBlock, statement("Task: Report status for this request."), contractPrecedence].join("\n\n"));
}

/**
 * Thin wrapper over the single trigger classification table.
 *
 * `CI_REBASE` also pushes from the container but is handled by its own,
 * stricter force-push clause before this check is reached.
 */
function isFixWritingTask(task: Pick<Task, "trigger">): boolean {
  return triggerTraits(task.trigger).pushesFromContainer;
}
