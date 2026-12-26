import type {
  GitLabIssuePayload,
  GitLabMergeRequestPayload,
  GitLabProjectPayload,
  GitLabUser,
  GitLabWebhookPayload,
  IssueRef,
  MergeRequestRef,
  ProjectRef,
} from "@ci-agent/shared";
import { parseSlashCommand } from "@ci-agent/shared";

export interface WebhookDecisionConfig {
  botUsername: string;
  ignoredUsers: string[];
  mergeRequestReviewTrigger?: MergeRequestReviewTriggerField;
  autoAssignBotReviewer?: boolean;
  autoAssignBotReviewerProjects?: string[];
  mrAutoFixEnabled?: boolean;
  issuePlanTriggerLabels?: string[];
  issuePlannedImplementationLabels?: string[];
}

export type MergeRequestReviewTriggerField = "assignee" | "reviewer";
export type IssueAutomationIntent = "plan" | "implementation";

const SUPPORTED_SLASH_COMMANDS = new Set([
  "review",
  "fix",
  "batch",
  "session",
  "ask",
  "plan",
  "cancel",
  "clear-context",
]);
const FOLLOWUP_NOTE_TYPES = new Set(["DiffNote", "DiscussionNote"]);
const AUTO_FIX_BOT_REVIEW_NOTE_TYPES = new Set(["DiffNote", "DiscussionNote"]);
const AUTO_FIX_ALLOWED_NOTE_TYPES = new Set(["Note", "DiffNote", "DiscussionNote"]);

export type WebhookValidationResult =
  | { valid: true }
  | { valid: false; reason: string };

export interface MergeRequestReviewFollowup {
  discussionId: string;
  noteId?: string;
  noteBody: string;
  authorUsername?: string;
}

export interface MergeRequestReviewFollowupDetails {
  sha?: string;
  author?: GitLabUser;
  head_pipeline?: {
    sha?: string;
  };
}

export function eventKind(payload: GitLabWebhookPayload): string {
  return payload.event_type ?? payload.object_kind ?? "unknown";
}

export function validateActionableWebhookPayload(
  payload: unknown,
  config: WebhookDecisionConfig,
): WebhookValidationResult {
  if (!isRecord(payload)) {
    return invalid("payload must be an object");
  }
  const webhookPayload = payload as GitLabWebhookPayload;
  const assignmentShapeValidation = validateAssignmentShapes(webhookPayload);
  if (assignmentShapeValidation && shouldValidateAssignmentShapes(webhookPayload)) {
    return assignmentShapeValidation;
  }
  if (
    shouldStopMergeRequestLifecycle(webhookPayload, config) ||
    shouldCreateAssignedReviewTask(webhookPayload, config) ||
    shouldConsiderBotSelfReviewTask(webhookPayload, config) ||
    shouldQueryMergeRequestReviewers(webhookPayload, config) ||
    shouldAutoAssignBotReviewer(webhookPayload, config) ||
    shouldConsiderMergeRequestAutoFixTask(webhookPayload, config) ||
    shouldConsiderMergeRequestReviewFollowupTask(webhookPayload, config)
  ) {
    return validateProject(webhookPayload) ?? validateMergeRequest(webhookPayload) ?? valid();
  }
  if (shouldConsiderMergeRequestPipelineFailedTask(webhookPayload, config)) {
    return validateProject(webhookPayload) ?? validateOptionalPipelineMergeRequest(webhookPayload) ?? valid();
  }
  if (shouldCreateIssuePlanTask(webhookPayload, config) || issueAutomationIntentFromPayload(webhookPayload, config)) {
    return validateProject(webhookPayload) ?? validateIssue(webhookPayload) ?? valid();
  }
  if (shouldProcessSlashCommand(webhookPayload, config) && hasHelpSlashCommand(webhookPayload)) {
    return validateProject(webhookPayload) ?? validateHelpTarget(webhookPayload) ?? valid();
  }
  if (shouldProcessSlashCommand(webhookPayload, config) && hasClearContextSlashCommand(webhookPayload)) {
    return validateProject(webhookPayload) ?? validateHelpTarget(webhookPayload) ?? valid();
  }
  if (shouldProcessSlashCommand(webhookPayload, config) && hasIssuePlanSlashCommand(webhookPayload)) {
    return validateProject(webhookPayload) ?? validatePlanTarget(webhookPayload) ?? valid();
  }
  if (shouldProcessSlashCommand(webhookPayload, config) && hasSupportedSlashCommand(webhookPayload)) {
    return validateProject(webhookPayload) ?? validateMergeRequest(webhookPayload) ?? valid();
  }
  return valid();
}

export function shouldConsiderMergeRequestAutoFixTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (config.mrAutoFixEnabled !== true) {
    return false;
  }
  if (eventKind(payload) !== "note") {
    return false;
  }

  const objectAttributes = payload.object_attributes;
  if (!isRecord(objectAttributes)) {
    return false;
  }
  if (objectAttributes["noteable_type"] !== "MergeRequest") {
    return false;
  }
  const action = objectAttributes["action"];
  if (typeof action === "string" && action !== "create") {
    return false;
  }
  const type = stringValue(objectAttributes["type"]);
  if (type && !AUTO_FIX_ALLOWED_NOTE_TYPES.has(type)) {
    return false;
  }
  const mr = payload.merge_request;
  if (!mr || !isOpenMergeRequest(mr)) {
    return false;
  }

  return isRelevantMergeRequestAutoFixNote({
    body: stringValue(objectAttributes["note"]) ?? "",
    system: objectAttributes["system"] === true,
    type,
    authorUsername: payload.user?.username,
    botUsername: config.botUsername,
    ignoredUsers: config.ignoredUsers,
  });
}

export function shouldConsiderMergeRequestPipelineFailedTask(
  payload: GitLabWebhookPayload,
  config?: Pick<WebhookDecisionConfig, "mrAutoFixEnabled">,
): boolean {
  if (config?.mrAutoFixEnabled !== true) {
    return false;
  }
  if (eventKind(payload) !== "pipeline" && payload.object_kind !== "pipeline") {
    return false;
  }
  const objectAttributes = payload.object_attributes;
  if (!isRecord(objectAttributes)) {
    return false;
  }
  return stringValue(objectAttributes["status"]) === "failed";
}

export function isRelevantMergeRequestAutoFixNote(input: {
  body: string;
  system?: boolean;
  type?: string;
  authorUsername?: string;
  botUsername: string;
  ignoredUsers?: string[];
}): boolean {
  if (input.system) {
    return false;
  }
  const body = input.body.trim();
  if (isNonActionableMergeRequestFixNote(body)) {
    return false;
  }
  const ignoredUsers = input.ignoredUsers ?? [];
  const author = input.authorUsername;
  if (!author || ignoredUsers.includes(author)) {
    return false;
  }
  if (isCiAgentStatusOrResultNote(body)) {
    return false;
  }
  if (author !== input.botUsername) {
    return true;
  }
  return isBotAuthoredReviewDiscussionNote(body, input.type);
}

export function shouldCreateAssignedReviewTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (!shouldConsiderMergeRequestReviewTask(payload, config)) {
    return false;
  }

  return hasMergeRequestReviewTrigger(payload, config);
}

export function shouldConsiderBotSelfReviewTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (eventKind(payload) !== "merge_request") {
    return false;
  }
  if (mergeRequestReviewTriggerField(config) !== "reviewer") {
    return false;
  }

  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  if (!mr || !isOpenMergeRequest(mr)) {
    return false;
  }

  const actor = payload.user?.username;
  if (!actor || actor !== config.botUsername || config.ignoredUsers.includes(actor)) {
    return false;
  }

  if (assignmentChangeUsers(payload, "reviewer", "current").some((user) => user.username === config.botUsername)) {
    return true;
  }

  return mr.action === "open" && assignmentUsers(payload.reviewers).some((user) => user.username === config.botUsername);
}

export function shouldConsiderMergeRequestReviewFollowupTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (eventKind(payload) !== "note") {
    return false;
  }

  const objectAttributes = payload.object_attributes;
  if (!isRecord(objectAttributes)) {
    return false;
  }
  if (objectAttributes["noteable_type"] !== "MergeRequest") {
    return false;
  }
  if (objectAttributes["system"] === true) {
    return false;
  }
  const action = objectAttributes["action"];
  if (typeof action === "string" && action !== "create") {
    return false;
  }
  if (typeof objectAttributes["type"] !== "string" || !FOLLOWUP_NOTE_TYPES.has(objectAttributes["type"])) {
    return false;
  }
  if (objectAttributes["resolvable"] !== true || objectAttributes["resolved"] !== false) {
    return false;
  }
  if (!stringValue(objectAttributes["discussion_id"])) {
    return false;
  }

  const note = String(objectAttributes["note"] ?? "").trim();
  if (isNonActionableMergeRequestFixNote(note)) {
    return false;
  }

  const actor = payload.user?.username;
  if (!actor || actor === config.botUsername || config.ignoredUsers.includes(actor)) {
    return false;
  }

  const mr = payload.merge_request;
  return Boolean(mr && isOpenMergeRequest(mr));
}

export function shouldCreateMergeRequestReviewFollowupTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
  details?: MergeRequestReviewFollowupDetails,
): boolean {
  if (!shouldConsiderMergeRequestReviewFollowupTask(payload, config)) {
    return false;
  }
  const authorUsername = details ? details.author?.username : payload.merge_request?.author?.username;
  return authorUsername === config.botUsername;
}

export function reviewFollowupFromPayload(payload: GitLabWebhookPayload): MergeRequestReviewFollowup | undefined {
  const objectAttributes = payload.object_attributes;
  if (!isRecord(objectAttributes)) {
    return undefined;
  }
  const discussionId = stringValue(objectAttributes["discussion_id"]);
  const noteBody = stringValue(objectAttributes["note"]);
  if (!discussionId || !noteBody) {
    return undefined;
  }
  const noteId = stringValue(objectAttributes["id"]) ?? stringValue(objectAttributes["note_id"]);
  return {
    discussionId,
    ...(noteId ? { noteId } : {}),
    noteBody,
    ...(payload.user?.username ? { authorUsername: payload.user.username } : {}),
  };
}

export function shouldConsiderMergeRequestReviewTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (eventKind(payload) !== "merge_request") {
    return false;
  }

  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  if (!mr || !isOpenMergeRequest(mr)) {
    return false;
  }

  const actor = payload.user?.username;
  if (!actor || actor === config.botUsername || config.ignoredUsers.includes(actor)) {
    return false;
  }

  return true;
}

export function shouldQueryMergeRequestReviewers(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  return shouldConsiderMergeRequestReviewTask(payload, config) &&
    mergeRequestReviewTriggerField(config) === "reviewer" &&
    !hasMergeRequestAssignmentPayload(payload, "reviewer");
}

export function shouldAutoAssignBotReviewer(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (!config.autoAssignBotReviewer || mergeRequestReviewTriggerField(config) !== "reviewer") {
    return false;
  }
  if (!shouldConsiderMergeRequestReviewTask(payload, config)) {
    return false;
  }

  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  if (!mr || mr.action !== "open") {
    return false;
  }

  const allowlist = config.autoAssignBotReviewerProjects ?? [];
  if (allowlist.length === 0) {
    return true;
  }
  const project = projectRefFromGitLabProject(payload.project);
  if (!project) {
    return false;
  }
  return allowlist.includes(String(project.id)) || allowlist.includes(project.pathWithNamespace);
}

/**
 * Whether this merge request event itself warrants an automatic re-review of
 * an MR that has already had one. Only `action: "update"` is narrowed: an
 * update reruns the review when it brings new commits (GitLab sets
 * `object_attributes.oldrev` on the update a push produces) or when it adds
 * the bot to the review trigger field (`changes`: in `current`, not in
 * `previous`), or re-requests the bot's review (isBotReviewReRequested).
 * Editing the assignee, title, labels or description does not, even when
 * the head still differs from the last reviewed one (a failed review leaves
 * `lastReviewedSha` behind). Other actions (open, reopen) keep the
 * previous behaviour.
 *
 * Deliberate exception: a delivery with no data at all for the trigger field
 * (some self-hosted GitLab CE versions omit `reviewers` and `changes.reviewers`;
 * the reviewer list then comes from the API) cannot show whether the bot was
 * just added, so it keeps the previous behaviour too.
 */
export function shouldRerunMergeRequestReview(
  payload: GitLabWebhookPayload,
  config: Pick<WebhookDecisionConfig, "botUsername" | "mergeRequestReviewTrigger">,
): boolean {
  if (eventKind(payload) !== "merge_request") {
    return true;
  }
  const mr = payload.object_attributes as (GitLabMergeRequestPayload & { oldrev?: unknown }) | undefined;
  if (mr?.action !== "update") {
    return true;
  }
  if (typeof mr.oldrev === "string" && mr.oldrev.trim()) {
    return true;
  }
  const field: MergeRequestReviewTriggerField = config.mergeRequestReviewTrigger ?? "reviewer";
  if (!hasMergeRequestAssignmentPayload(payload, field)) {
    return true;
  }
  const isBot = (user: GitLabUser) => user.username === config.botUsername;
  const current = assignmentChangeUsers(payload, field, "current").filter(isBot);
  const previous = assignmentChangeUsers(payload, field, "previous").filter(isBot);
  return (current.length > 0 && previous.length === 0) || isMergeRequestReviewReRequested(payload, config);
}

type ReviewerChangeEntry = GitLabUser & { re_requested?: unknown };

/**
 * GitLab's "Re-request review" in the Reviewer panel leaves the reviewer list
 * unchanged: its `action: "update"` carries the bot in both
 * `changes.reviewers` lists, its entry's `re_requested` going from false to
 * true (GitLab webhook docs, "Re-request review events"; captured from this
 * deployment's GitLab 18.11.9, with the bot's `state` "unreviewed" on both
 * sides, since the bot never submits a review). A GitLab without the field
 * sends identical entries, which cannot be told apart from other reviewer
 * edits, so it is not recognised there.
 */
function isBotReviewReRequested(current: GitLabUser[], previous: GitLabUser[]): boolean {
  const after = current[0] as ReviewerChangeEntry | undefined;
  const before = previous[0] as ReviewerChangeEntry | undefined;
  return Boolean(after && before && after.re_requested === true && before.re_requested !== true);
}

/** This update re-requested the bot's review from GitLab's Reviewer panel (reviewer mode only). */
export function isMergeRequestReviewReRequested(
  payload: GitLabWebhookPayload,
  config: Pick<WebhookDecisionConfig, "botUsername" | "mergeRequestReviewTrigger">,
): boolean {
  if (eventKind(payload) !== "merge_request" || (config.mergeRequestReviewTrigger ?? "reviewer") !== "reviewer") {
    return false;
  }
  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  if (mr?.action !== "update") {
    return false;
  }
  const isBot = (user: GitLabUser) => user.username === config.botUsername;
  return isBotReviewReRequested(
    assignmentChangeUsers(payload, "reviewer", "current").filter(isBot),
    assignmentChangeUsers(payload, "reviewer", "previous").filter(isBot),
  );
}

export function shouldCloseMergeRequestLifecycle(payload: GitLabWebhookPayload): boolean {
  if (eventKind(payload) !== "merge_request") {
    return false;
  }

  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  if (!mr) {
    return false;
  }
  return mr.state === "merged" || mr.state === "closed" || mr.action === "merge" || mr.action === "close";
}

/** A merge request event that merged it (not a close without merge). */
export function isMergedMergeRequestEvent(payload: GitLabWebhookPayload): boolean {
  if (eventKind(payload) !== "merge_request") return false;
  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  return mr?.state === "merged" || mr?.action === "merge";
}

export function shouldStopMergeRequestLifecycle(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (shouldCloseMergeRequestLifecycle(payload)) {
    return true;
  }
  if (eventKind(payload) !== "merge_request") {
    return false;
  }

  const assignmentField = mergeRequestReviewTriggerField(config);
  const previous = assignmentChangeUsers(payload, assignmentField, "previous");
  const current = assignmentChangeUsers(payload, assignmentField, "current");
  return Boolean(
    previous.some((user) => user.username === config.botUsername) &&
      !current.some((user) => user.username === config.botUsername),
  );
}

/**
 * How this merge_request update moved the bot in the review trigger field
 * (reviewers; assignees in assignee mode): "added" when the bot is in the
 * change's `current` side but not its `previous` side, "removed" for the
 * reverse. A change block without a `previous` side records no transition.
 *
 * GitLab does not touch the MR's `updated_at` for a reviewer change, so the
 * removal and the re-add of the bot carry the same timestamp; callers judge
 * these two by GitLab's live state, not by the payload timestamp (D-17,
 * docs/design/debt-list.md).
 */
export function botReviewAssignmentTransition(
  payload: GitLabWebhookPayload,
  config: Pick<WebhookDecisionConfig, "botUsername" | "mergeRequestReviewTrigger">,
): "added" | "removed" | undefined {
  if (eventKind(payload) !== "merge_request") {
    return undefined;
  }
  const field = config.mergeRequestReviewTrigger ?? "reviewer";
  const change = payload.changes?.[field === "reviewer" ? "reviewers" : "assignees"];
  const hasPreviousSide = Array.isArray(change) ? change.length >= 2 : isRecord(change) && Array.isArray(change.previous);
  if (!hasPreviousSide) {
    return undefined;
  }
  const isBot = (user: GitLabUser) => user.username === config.botUsername;
  const before = assignmentChangeUsers(payload, field, "previous").some(isBot);
  const after = assignmentChangeUsers(payload, field, "current").some(isBot);
  if (!before && after) return "added";
  if (before && !after) return "removed";
  return undefined;
}

export function shouldCreateIssuePlanTask(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (!shouldConsiderIssueAutomation(payload, config)) {
    return false;
  }

  return hasIssueAssignee(payload, config.botUsername);
}

export function issueAutomationIntentFromPayload(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): IssueAutomationIntent | undefined {
  if (!shouldConsiderIssueAutomation(payload, config)) {
    return undefined;
  }
  if (!hasIssueAssignee(payload, config.botUsername)) {
    return undefined;
  }

  const implementationLabels = config.issuePlannedImplementationLabels ?? [];
  const planLabels = config.issuePlanTriggerLabels ?? [];
  const labels = issueLabelNamesFromPayload(payload);
  const hasImplementationLabel = hasAnyLabel(labels, implementationLabels);
  const hasPlanLabel = hasAnyLabel(labels, planLabels);
  if (!hasImplementationLabel && !hasPlanLabel) {
    return undefined;
  }

  const issue = payload.object_attributes as GitLabIssuePayload | undefined;
  const openedNow = issue?.action === "open" || issue?.action === "reopen";
  const botAssignedNow = hasNewIssueAssignee(payload, config.botUsername);
  const targetLabelAddedNow = hasImplementationLabel
    ? hasNewIssueLabel(payload, implementationLabels)
    : hasNewIssueLabel(payload, planLabels);
  if (!openedNow && !botAssignedNow && !targetLabelAddedNow) {
    return undefined;
  }

  return hasImplementationLabel ? "implementation" : "plan";
}

export function issueLabelNamesFromPayload(payload: GitLabWebhookPayload): string[] {
  const names = new Set<string>();
  for (const source of [
    (payload.object_attributes as Partial<GitLabIssuePayload> | undefined)?.labels,
    payload.labels,
    currentLabelChangeValue(payload),
    payload.issue?.labels,
  ]) {
    for (const name of labelNames(source)) {
      names.add(name);
    }
  }
  return [...names];
}

function shouldConsiderIssueAutomation(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (eventKind(payload) !== "issue") {
    return false;
  }

  const issue = payload.object_attributes as GitLabIssuePayload | undefined;
  if (!issue || !isOpenIssue(issue)) {
    return false;
  }

  const actor = payload.user?.username;
  if (!actor || actor === config.botUsername || config.ignoredUsers.includes(actor)) {
    return false;
  }

  return true;
}

export function shouldProcessSlashCommand(
  payload: GitLabWebhookPayload,
  config: WebhookDecisionConfig,
): boolean {
  if (eventKind(payload) !== "note") {
    return false;
  }

  const note = String(payload.object_attributes?.note ?? "").trim();
  if (!note.startsWith("/")) {
    return false;
  }

  const actor = payload.user?.username;
  return Boolean(actor && actor !== config.botUsername && !config.ignoredUsers.includes(actor));
}

export function getNoteBody(payload: GitLabWebhookPayload): string {
  return String(payload.object_attributes?.note ?? "");
}

export function gitLabWebhookNoteId(payload: unknown): number | undefined {
  const attributes = isRecord(payload) && isRecord(payload.object_attributes) ? payload.object_attributes : undefined;
  const value = attributes?.id ?? attributes?.note_id;
  const id = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function projectFromPayload(payload: GitLabWebhookPayload): ProjectRef {
  const project = projectRefFromGitLabProject(payload.project as GitLabProjectPayload | undefined);
  if (!project) {
    throw new Error("GitLab webhook payload is missing project");
  }
  return project;
}

export function mergeRequestFromPayload(payload: GitLabWebhookPayload): MergeRequestRef {
  const source = mergeRequestAttributes(payload);
  if (!source) {
    throw new Error("GitLab webhook payload is missing merge request");
  }
  const payloadProject = projectRefFromGitLabProject(payload.project);
  const targetProject = projectRefFromGitLabProject(source.target, source.target_project_id) ??
    projectRefFromGitLabProject(source.target_project, source.target_project_id) ??
    payloadProject;
  const sourceProject = projectRefFromGitLabProject(source.source, source.source_project_id) ??
    projectRefFromGitLabProject(source.source_project, source.source_project_id) ??
    sourceProjectFallback(source, targetProject);
  return {
    iid: source.iid,
    title: source.title,
    sourceBranch: source.source_branch,
    targetBranch: source.target_branch,
    ...(sourceProject ? { sourceProject } : {}),
    ...(targetProject ? { targetProject } : {}),
    webUrl: source.web_url ?? source.url,
  };
}

export function issueFromPayload(payload: GitLabWebhookPayload): IssueRef {
  const objectAttributes = payload.object_attributes as Partial<GitLabIssuePayload> | undefined;
  const source = hasIssueIid(objectAttributes) ? objectAttributes : payload.issue;
  if (!source) {
    throw new Error("GitLab webhook payload is missing issue");
  }
  const labels = issueLabelNamesFromPayload(payload);
  return {
    iid: source.iid,
    title: source.title,
    description: source.description,
    state: source.state,
    webUrl: source.web_url ?? source.url,
    ...(labels.length > 0 ? { labels } : {}),
  };
}

export function headShaFromMergeRequestPayload(payload: GitLabWebhookPayload): string | undefined {
  const mr = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  const fromMr = mr?.last_commit?.id ?? mr?.last_commit?.sha;
  if (fromMr) {
    return fromMr;
  }

  const fromMergeRequest = payload.merge_request?.last_commit?.id ?? payload.merge_request?.last_commit?.sha;
  if (fromMergeRequest) {
    return fromMergeRequest;
  }

  const change = payload.changes?.last_commit as
    | { current?: { id?: string; sha?: string }; previous?: { id?: string; sha?: string } }
    | undefined;
  return change?.current?.id ?? change?.current?.sha;
}

function isOpenMergeRequest(mr: GitLabMergeRequestPayload): boolean {
  return mr.state === "opened" || mr.action === "open" || mr.action === "reopen" || mr.action === "update";
}

function isOpenIssue(issue: GitLabIssuePayload): boolean {
  return issue.state === "opened" || issue.action === "open" || issue.action === "reopen" || issue.action === "update";
}

function hasMergeRequestReviewTrigger(payload: GitLabWebhookPayload, config: WebhookDecisionConfig): boolean {
  const field = mergeRequestReviewTriggerField(config);
  const directUsers = assignmentUsers(payload[field === "reviewer" ? "reviewers" : "assignees"]);
  if (directUsers.some((user) => user.username === config.botUsername)) {
    return true;
  }

  return assignmentChangeUsers(payload, field, "current").some((user) => user.username === config.botUsername);
}

function hasIssueAssignee(payload: GitLabWebhookPayload, botUsername: string): boolean {
  const directAssignees = assignmentUsers(payload.assignees);
  if (directAssignees.some((user) => user.username === botUsername)) {
    return true;
  }

  return assignmentChangeUsers(payload, "assignee", "current").some((user) => user.username === botUsername);
}

function hasNewIssueAssignee(payload: GitLabWebhookPayload, botUsername: string): boolean {
  const current = assignmentChangeUsers(payload, "assignee", "current");
  if (!current.some((user) => user.username === botUsername)) {
    return false;
  }
  return !assignmentChangeUsers(payload, "assignee", "previous").some((user) => user.username === botUsername);
}

function hasNewIssueLabel(payload: GitLabWebhookPayload, targets: string[]): boolean {
  const normalizedTargets = new Set(targets.map(normalizeLabelName).filter(Boolean));
  if (normalizedTargets.size === 0) {
    return false;
  }
  const current = new Set(labelNames(currentLabelChangeValue(payload)).map(normalizeLabelName));
  if (![...normalizedTargets].some((label) => current.has(label))) {
    return false;
  }
  const previous = new Set(labelNames(previousLabelChangeValue(payload)).map(normalizeLabelName));
  return [...normalizedTargets].some((label) => current.has(label) && !previous.has(label));
}

function hasAnyLabel(labels: string[], targets: string[]): boolean {
  const normalizedLabels = new Set(labels.map(normalizeLabelName));
  return targets.some((target) => normalizedLabels.has(normalizeLabelName(target)));
}

export function mergeRequestReviewTriggerField(config: WebhookDecisionConfig): MergeRequestReviewTriggerField {
  return config.mergeRequestReviewTrigger ?? "reviewer";
}

function hasMergeRequestAssignmentPayload(
  payload: GitLabWebhookPayload,
  field: MergeRequestReviewTriggerField,
): boolean {
  const payloadField = field === "reviewer" ? "reviewers" : "assignees";
  return payload[payloadField] !== undefined || payload.changes?.[payloadField] !== undefined;
}

function mergeRequestAttributes(payload: GitLabWebhookPayload): GitLabMergeRequestPayload | undefined {
  // Pipeline events have their own iid. Only the nested MR identifies the repair target.
  if (eventKind(payload) === "pipeline" || payload.object_kind === "pipeline") return payload.merge_request;
  const attributes = payload.object_attributes as GitLabMergeRequestPayload | undefined;
  return typeof attributes?.iid === "number" ? attributes : payload.merge_request;
}

function hasIssueIid(value: Partial<GitLabIssuePayload> | undefined): value is GitLabIssuePayload {
  return typeof value?.iid === "number";
}

function validateProject(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  const project = payload.project as GitLabProjectPayload | undefined;
  if (!project) {
    return invalid("missing project");
  }
  if (typeof project.id !== "number" || typeof project.path_with_namespace !== "string") {
    return invalid("invalid project");
  }
  return undefined;
}

function validateMergeRequest(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  const source = mergeRequestAttributes(payload);
  if (!source) {
    return invalid("missing merge request");
  }
  if (
    typeof source.iid !== "number" ||
    typeof source.source_branch !== "string" ||
    typeof source.target_branch !== "string"
  ) {
    return invalid("invalid merge request");
  }
  return validateMergeRequestProjectRefs(payload, source);
}

function validateOptionalPipelineMergeRequest(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  if (!payload.merge_request) {
    return undefined;
  }
  return validateMergeRequest(payload);
}

function validateIssue(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  const objectAttributes = payload.object_attributes as Partial<GitLabIssuePayload> | undefined;
  const source = hasIssueIid(objectAttributes) ? objectAttributes : payload.issue;
  if (!source) {
    return invalid("missing issue");
  }
  if (typeof source.iid !== "number") {
    return invalid("invalid issue");
  }
  return undefined;
}

function validateHelpTarget(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  if (hasHelpIssueTarget(payload)) {
    return validateIssue(payload);
  }
  if (hasHelpMergeRequestTarget(payload)) {
    return validateMergeRequest(payload);
  }
  return invalid("missing help target");
}

function validatePlanTarget(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  if (hasHelpMergeRequestTarget(payload)) {
    return validateMergeRequest(payload);
  }
  if (hasHelpIssueTarget(payload)) {
    return validateIssue(payload);
  }
  return invalid("missing plan target");
}

function projectRefFromGitLabProject(
  project: unknown,
  fallbackId?: number,
): ProjectRef | undefined {
  if (!isRecord(project)) {
    return undefined;
  }
  const rawId = project.id;
  if (rawId !== undefined && typeof rawId !== "number") {
    return undefined;
  }
  const id = typeof rawId === "number" ? rawId : fallbackId;
  if (typeof id !== "number" || typeof project.path_with_namespace !== "string") {
    return undefined;
  }
  return {
    id,
    pathWithNamespace: project.path_with_namespace,
    ...(typeof project.web_url === "string" ? { webUrl: project.web_url } : {}),
    ...(typeof project.default_branch === "string" ? { defaultBranch: project.default_branch } : {}),
  };
}

function sourceProjectFallback(
  mergeRequest: Pick<GitLabMergeRequestPayload, "source" | "source_project" | "source_project_id">,
  targetProject: ProjectRef | undefined,
): ProjectRef | undefined {
  const sourcePath = projectPathFromGitLabProject(mergeRequest.source) ??
    projectPathFromGitLabProject(mergeRequest.source_project);
  if (sourcePath && targetProject && sourcePath !== targetProject.pathWithNamespace) {
    return undefined;
  }
  if (mergeRequest.source_project_id !== undefined && mergeRequest.source_project_id !== targetProject?.id) {
    return undefined;
  }
  return targetProject;
}

function validateMergeRequestProjectRefs(
  payload: GitLabWebhookPayload,
  mergeRequest: GitLabMergeRequestPayload,
): WebhookValidationResult | undefined {
  const payloadProject = projectRefFromGitLabProject(payload.project);
  const targetPairValidation = validateEmbeddedProjectPair(
    "target",
    mergeRequest.target,
    mergeRequest.target_project,
    mergeRequest.target_project_id,
  );
  if (targetPairValidation) {
    return targetPairValidation;
  }
  const sourcePairValidation = validateEmbeddedProjectPair(
    "source",
    mergeRequest.source,
    mergeRequest.source_project,
    mergeRequest.source_project_id,
  );
  if (sourcePairValidation) {
    return sourcePairValidation;
  }
  const targetInput = mergeRequest.target ?? mergeRequest.target_project;
  const sourceInput = mergeRequest.source ?? mergeRequest.source_project;
  const targetProject = projectRefFromGitLabProject(mergeRequest.target, mergeRequest.target_project_id) ??
    projectRefFromGitLabProject(mergeRequest.target_project, mergeRequest.target_project_id);

  if (payloadProject && targetProject && !isSameProjectRef(payloadProject, targetProject)) {
    return invalid("target project mismatch");
  }
  if (
    payloadProject &&
    typeof mergeRequest.target_project_id === "number" &&
    mergeRequest.target_project_id !== payloadProject.id
  ) {
    return invalid("target project mismatch");
  }
  const targetPath = projectPathFromGitLabProject(targetInput);
  if (!targetProject && payloadProject && targetPath && targetPath !== payloadProject.pathWithNamespace) {
    return invalid("target project mismatch");
  }

  const sourceProject = projectRefFromGitLabProject(mergeRequest.source, mergeRequest.source_project_id) ??
    projectRefFromGitLabProject(mergeRequest.source_project, mergeRequest.source_project_id);
  const targetProjectRef = targetProject ?? payloadProject;
  if (
    sourceProject &&
    targetProjectRef &&
    hasConflictingProjectIdentity(sourceProject, targetProjectRef)
  ) {
    return invalid("source project mismatch");
  }
  if (
    sourceProject &&
    typeof mergeRequest.source_project_id === "number" &&
    sourceProject.id !== mergeRequest.source_project_id
  ) {
    return invalid("source project mismatch");
  }
  const sourcePath = projectPathFromGitLabProject(sourceInput);
  if (!sourceProject && targetProjectRef && sourcePath && sourcePath !== targetProjectRef.pathWithNamespace) {
    return invalid("missing source project");
  }
  const targetProjectId = targetProject?.id ?? payloadProject?.id;
  if (
    !sourceProject &&
    typeof mergeRequest.source_project_id === "number" &&
    targetProjectId !== undefined &&
    mergeRequest.source_project_id !== targetProjectId
  ) {
    return invalid("missing source project");
  }
  return undefined;
}

function validateEmbeddedProjectPair(
  role: "source" | "target",
  primary: unknown,
  legacy: unknown,
  fallbackId?: number,
): WebhookValidationResult | undefined {
  const primaryValidation = validateEmbeddedProject(role, primary);
  if (primaryValidation) {
    return primaryValidation;
  }
  const legacyValidation = validateEmbeddedProject(role, legacy);
  if (legacyValidation) {
    return legacyValidation;
  }

  const primaryPath = projectPathFromGitLabProject(primary);
  const legacyPath = projectPathFromGitLabProject(legacy);
  if (primaryPath && legacyPath && primaryPath !== legacyPath) {
    return invalid(`${role} project mismatch`);
  }

  const primaryRef = projectRefFromGitLabProject(primary, fallbackId);
  const legacyRef = projectRefFromGitLabProject(legacy, fallbackId);
  if (primaryRef && legacyRef && !isSameProjectRef(primaryRef, legacyRef)) {
    return invalid(`${role} project mismatch`);
  }
  return undefined;
}

function validateEmbeddedProject(
  role: "source" | "target",
  project: unknown,
): WebhookValidationResult | undefined {
  if (project === undefined) {
    return undefined;
  }
  if (!isRecord(project)) {
    return invalid(`invalid ${role} project`);
  }
  const rawId = project.id;
  if (rawId !== undefined && typeof rawId !== "number") {
    return invalid(`invalid ${role} project`);
  }
  if (typeof project.path_with_namespace !== "string") {
    return invalid(`invalid ${role} project`);
  }
  return undefined;
}

function projectPathFromGitLabProject(project: unknown): string | undefined {
  return isRecord(project) && typeof project.path_with_namespace === "string"
    ? project.path_with_namespace
    : undefined;
}

function isSameProjectRef(left: ProjectRef, right: ProjectRef): boolean {
  return left.id === right.id && left.pathWithNamespace === right.pathWithNamespace;
}

function hasConflictingProjectIdentity(left: ProjectRef, right: ProjectRef): boolean {
  return (left.id === right.id || left.pathWithNamespace === right.pathWithNamespace) && !isSameProjectRef(left, right);
}

function validateAssignmentShapes(payload: GitLabWebhookPayload): WebhookValidationResult | undefined {
  if (payload.assignees !== undefined) {
    const directValidation = validateUserListShape(payload.assignees, "assignees");
    if (directValidation) {
      return directValidation;
    }
  }

  if (payload.reviewers !== undefined) {
    const directValidation = validateUserListShape(payload.reviewers, "reviewers");
    if (directValidation) {
      return directValidation;
    }
  }

  const assigneesValidation = validateUserChangeShape(payload.changes?.assignees, "assignees");
  if (assigneesValidation) {
    return assigneesValidation;
  }
  return validateUserChangeShape(payload.changes?.reviewers, "reviewers");
}

function validateUserChangeShape(value: unknown, fieldName: "assignees" | "reviewers"): WebhookValidationResult | undefined {
  const change = value;
  if (change === undefined) {
    return undefined;
  }
  if (Array.isArray(change)) {
    if (change.length !== 2) {
      return invalid(`invalid ${fieldName}`);
    }
    const previousValidation = validateUserListShape(change[0], fieldName);
    if (previousValidation) {
      return previousValidation;
    }
    return validateUserListShape(change[1], fieldName);
  }
  if (!isRecord(change)) {
    return invalid(`invalid ${fieldName}`);
  }
  if (change.current !== undefined) {
    const currentValidation = validateUserListShape(change.current, fieldName);
    if (currentValidation) {
      return currentValidation;
    }
  }
  if (change.previous !== undefined) {
    const previousValidation = validateUserListShape(change.previous, fieldName);
    if (previousValidation) {
      return previousValidation;
    }
  }
  return undefined;
}

function validateUserListShape(value: unknown, fieldName: "assignees" | "reviewers"): WebhookValidationResult | undefined {
  if (!Array.isArray(value)) {
    return invalid(`invalid ${fieldName}`);
  }
  if (value.some((user) => !isGitLabUserWithUsername(user))) {
    return invalid(`invalid ${fieldName}`);
  }
  return undefined;
}

function shouldValidateAssignmentShapes(payload: GitLabWebhookPayload): boolean {
  const kind = eventKind(payload);
  return kind === "merge_request" || kind === "issue";
}

function hasSupportedSlashCommand(payload: GitLabWebhookPayload): boolean {
  const note = String(payload.object_attributes?.note ?? "").trim();
  const [head = ""] = note.split(/\s+/, 1);
  return SUPPORTED_SLASH_COMMANDS.has(head.slice(1).toLowerCase());
}

function hasIssuePlanSlashCommand(payload: GitLabWebhookPayload): boolean {
  const note = String(payload.object_attributes?.note ?? "").trim();
  const [head = ""] = note.split(/\s+/, 1);
  return head.slice(1).toLowerCase() === "plan";
}

function hasClearContextSlashCommand(payload: GitLabWebhookPayload): boolean {
  const note = String(payload.object_attributes?.note ?? "").trim();
  const [head = ""] = note.split(/\s+/, 1);
  return head.slice(1).toLowerCase() === "clear-context";
}

function hasHelpSlashCommand(payload: GitLabWebhookPayload): boolean {
  try {
    return parseSlashCommand(String(payload.object_attributes?.note ?? ""))?.kind === "help";
  } catch {
    return false;
  }
}

function hasHelpIssueTarget(payload: GitLabWebhookPayload): boolean {
  return Boolean(payload.issue) || hasObjectAttributeIssueShape(payload);
}

function hasHelpMergeRequestTarget(payload: GitLabWebhookPayload): boolean {
  return Boolean(payload.merge_request) || hasObjectAttributeMergeRequestShape(payload);
}

function hasObjectAttributeIssueShape(payload: GitLabWebhookPayload): boolean {
  const attributes = payload.object_attributes;
  return typeof attributes?.iid === "number" && !hasObjectAttributeMergeRequestShape(payload);
}

function hasObjectAttributeMergeRequestShape(payload: GitLabWebhookPayload): boolean {
  const attributes = payload.object_attributes;
  return typeof attributes?.iid === "number" &&
    typeof attributes.source_branch === "string" &&
    typeof attributes.target_branch === "string";
}

function isCiAgentStatusOrResultNote(body: string): boolean {
  return body.includes("ci-agent:comment-kind=status") ||
    body.includes("ci-agent:comment-kind=plan-action") ||
    body.includes("ci-agent:comment-kind=followup-fix") ||
    body.includes("ci-agent:comment-kind=auto-fix-result") ||
    /^###\s+CI Agent (?:任务|task)/i.test(body);
}

export function isNonActionableMergeRequestFixNote(body: string): boolean {
  if (!body || body.startsWith("/")) {
    return true;
  }
  return isPreviewLinkNote(body);
}

function isPreviewLinkNote(body: string): boolean {
  return /^PR Preview:\s*(?:https?:\/\/\S+|\[[^\]]+\]\([^)]+\))\s*$/i.test(body);
}

function isBotAuthoredReviewDiscussionNote(body: string, type: string | undefined): boolean {
  return body.includes("ci-agent:comment-kind=review") ||
    (type !== undefined && AUTO_FIX_BOT_REVIEW_NOTE_TYPES.has(type));
}

function assignmentChangeUsers(
  payload: GitLabWebhookPayload,
  field: MergeRequestReviewTriggerField,
  key: "current" | "previous",
): GitLabUser[] {
  const change = payload.changes?.[field === "reviewer" ? "reviewers" : "assignees"];
  if (Array.isArray(change)) {
    return assignmentUsers(change[key === "previous" ? 0 : 1]);
  }
  if (!isRecord(change)) {
    return [];
  }
  return assignmentUsers(change[key]);
}

function assignmentUsers(value: unknown): GitLabUser[] {
  return Array.isArray(value) ? value.filter(isGitLabUserWithUsername) : [];
}

function currentLabelChangeValue(payload: GitLabWebhookPayload): unknown {
  const change = payload.changes?.labels;
  if (Array.isArray(change)) {
    return change[1];
  }
  if (!isRecord(change)) {
    return undefined;
  }
  return change.current;
}

function previousLabelChangeValue(payload: GitLabWebhookPayload): unknown {
  const change = payload.changes?.labels;
  if (Array.isArray(change)) {
    return change[0];
  }
  if (!isRecord(change)) {
    return undefined;
  }
  return change.previous;
}

function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((label) => {
      if (typeof label === "string") {
        return label.trim();
      }
      if (!isRecord(label)) {
        return undefined;
      }
      return stringValue(label.title) ?? stringValue(label.name);
    })
    .filter((label): label is string => Boolean(label));
}

function normalizeLabelName(value: string): string {
  return value.trim().toLowerCase();
}

function isGitLabUserWithUsername(value: unknown): value is GitLabUser {
  return isRecord(value) && typeof value.username === "string";
}

function valid(): WebhookValidationResult {
  return { valid: true };
}

function invalid(reason: string): WebhookValidationResult {
  return { valid: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number") {
    return String(value);
  }
  return undefined;
}
