// Plan archive page and plan actions (approve / revise / annotate), moved
// verbatim out of the former http/helpers.ts (consolidation-plan-2026-11 §5
// 1.1).
import { renderTerminalLinkErrorPage } from "./operator-auth.ts";
import { CLEAR_PLAN_WAIT, escapeScriptString } from "./plannotator-proxy.ts";
import type { GitLabWebhookPayload, IssueRef, ProjectRef, SlashCommand, Task } from "@ci-agent/shared";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Marked } from "marked";
import { decodeHTMLAttribute } from "entities";
import { buildLocalPlannotatorProxyUrl } from "../local-plannotator.ts";
import { taskConsoleUrl } from "../reporter.ts";
import { planHash, planReviewUrl } from "../plan-artifacts.ts";
import { isAgyIssuePlan } from "../coding-agent-addons.ts";
import type { AppConfig } from "../config.ts";
import type { IssuePlanAction, IssuePlanArtifact, MergeRequestPlanAction, MergeRequestPlanArtifact, PlanArtifactStore, TaskStore } from "../store.ts";
import type { FastifyReply } from "fastify";
import { isRecord } from "./task-enqueue.ts";
import { escapeHtml, joinUrlPath } from "./html.ts";

export function isPlanAnnotationPending(artifact: Pick<IssuePlanArtifact, "plannotatorJson">): boolean {
  const value = artifact.plannotatorJson;
  return isRecord(value) && value["pending"] === true;
}

export type PlanArtifact = IssuePlanArtifact | MergeRequestPlanArtifact;

export type PlanAction = IssuePlanAction | MergeRequestPlanAction;

export interface PlanArchiveContext {
  artifact: PlanArtifact;
  task: Task;
  markdown: string;
}

interface PlanArchiveDisplay {
  localAnnotationUnavailable?: true;
  continued?: boolean;
}

export function isMergeRequestPlanArtifact(artifact: PlanArtifact): artifact is MergeRequestPlanArtifact {
  return "mergeRequestIid" in artifact;
}

export async function getPlanArtifactForSourceToken(
  store: PlanArtifactStore,
  artifactId: string,
  sourceTokenHash: string,
): Promise<PlanArtifact | undefined> {
  return await store.getIssuePlanArtifactForSourceToken(artifactId, sourceTokenHash) ??
    await store.getMergeRequestPlanArtifactForSourceToken(artifactId, sourceTokenHash);
}

export async function loadPlanArchiveContext(store: TaskStore, artifactId: string): Promise<PlanArchiveContext | undefined> {
  const artifact = await store.getIssuePlanArtifact(artifactId) ?? await store.getMergeRequestPlanArtifact(artifactId);
  if (!artifact) {
    return undefined;
  }
  const task = await store.getTask(artifact.taskId);
  if (!task) {
    return undefined;
  }
  let markdown = "";
  try {
    markdown = await readFile(artifact.sourcePath, "utf8");
    if (isMergeRequestPlanArtifact(artifact) && artifact.approvedAt && planHash(markdown) !== artifact.planHash) {
      markdown = "The original approved plan is unavailable. Its content does not match the approved version.";
    }
  } catch {
    markdown = "Plan source file is no longer available.";
  }
  return { artifact, task, markdown };
}

export async function renderPlanArchiveReply(
  reply: FastifyReply,
  store: TaskStore,
  config: AppConfig,
  artifactId: string,
  display: PlanArchiveDisplay = {},
): Promise<FastifyReply> {
  const context = await loadPlanArchiveContext(store, artifactId);
  if (!context) {
    return reply
      .code(404)
      .type("text/html")
      .send(renderTerminalLinkErrorPage("Plan Artifact Not Found", "The requested issue plan artifact was not found."));
  }
  const actions = isMergeRequestPlanArtifact(context.artifact)
    ? await store.listMergeRequestPlanActions(context.artifact.projectId, context.artifact.mergeRequestIid)
    : await store.listIssuePlanActions(context.artifact.projectId, context.artifact.issueIid);
  const archiveUrl = buildPlanArchiveUrl(config.publicBaseUrl, context.artifact.id);
  const scriptNonce = randomBytes(16).toString("base64");
  return reply
    .type("text/html")
    .header("content-security-policy", planArchiveContentSecurityPolicy(scriptNonce, archiveUrl, actions))
    .send(renderPlanArchivePage({
      ...context,
      actions,
      publicBaseUrl: config.publicBaseUrl,
      archiveUrl,
      scriptNonce,
      ...display,
    }));
}

// Plan text is agent output that issue/MR content can steer, so the archive
// page must not let it load anything on its own: only the page's own nonce
// script runs, it may only call the action endpoint, and images are limited to
// this server, data URIs and the GitLab avatar origins recorded on actions.
export function planArchiveContentSecurityPolicy(
  scriptNonce: string,
  archiveUrl: string,
  actions: readonly Pick<PlanAction, "actorAvatarUrl">[],
): string {
  const origins = (values: readonly (string | undefined)[]) => [...new Set(values.flatMap((value) => {
    try {
      const url = value ? new URL(value) : undefined;
      return url && (url.protocol === "https:" || url.protocol === "http:") ? [url.origin] : [];
    } catch {
      return [];
    }
  }))];
  return [
    "default-src 'none'",
    `script-src 'nonce-${scriptNonce}'`,
    "style-src 'unsafe-inline'",
    ["img-src 'self' data:", ...origins(actions.map((action) => action.actorAvatarUrl))].join(" "),
    ["connect-src 'self'", ...origins([archiveUrl])].join(" "),
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function buildPlanArchiveUrl(publicBaseUrl: string, artifactId: string): string {
  const base = new URL(publicBaseUrl);
  base.pathname = joinUrlPath(base.pathname, "web", "plans", artifactId);
  base.search = "";
  base.hash = "";
  return base.toString();
}

export type PlanArchiveActionBody =
  | { action: "approve" }
  | { action: "revise"; feedback: string };

export const PLAN_ACTION_COMMENT_MARKER = "<!-- ci-agent:comment-kind=plan-action -->";

export type IssuePlanActionResult = {
  status?: string;
  taskId?: string;
  reason?: string;
  gitlabNoteId: string;
};

export function parsePlanArchiveActionBody(body: unknown):
  | ({ valid: true } & PlanArchiveActionBody)
  | { valid: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { valid: false, error: "JSON body is required" };
  }
  const record = body as Record<string, unknown>;
  if (record["action"] === "approve") {
    return { valid: true, action: "approve" };
  }
  if (record["action"] === "revise") {
    const feedback = typeof record["feedback"] === "string" ? record["feedback"].trim() : "";
    if (!feedback) {
      return { valid: false, error: "Feedback is required" };
    }
    return { valid: true, action: "revise", feedback };
  }
  return { valid: false, error: "Unsupported plan action" };
}

export function parsePlannotatorNativeAction(
  method: string,
  pathname: string,
  body: unknown,
): PlanArchiveActionBody | undefined {
  if (method !== "POST") {
    return undefined;
  }
  if (pathname === "/api/approve") {
    return { action: "approve" };
  }
  if (pathname !== "/api/deny" && pathname !== "/api/feedback") {
    return undefined;
  }
  const feedback = plannotatorFeedbackFromBody(body);
  if (!feedback) {
    return undefined;
  }
  return { action: "revise", feedback };
}

export function plannotatorFeedbackFromBody(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  const feedback = typeof record["feedback"] === "string" ? record["feedback"].trim() : "";
  if (!feedback) {
    return undefined;
  }
  const annotationSummary = plannotatorAnnotationSummary(record);
  return annotationSummary ? `${feedback}\n\n${annotationSummary}` : feedback;
}

export function plannotatorAnnotationSummary(record: Record<string, unknown>): string | undefined {
  const annotations = Array.isArray(record["annotations"]) ? record["annotations"] : [];
  const codeAnnotations = Array.isArray(record["codeAnnotations"]) ? record["codeAnnotations"] : [];
  const parts = [
    annotations.length > 0 ? `${annotations.length} annotation${annotations.length === 1 ? "" : "s"}` : undefined,
    codeAnnotations.length > 0
      ? `${codeAnnotations.length} code annotation${codeAnnotations.length === 1 ? "" : "s"}`
      : undefined,
  ].filter(Boolean);
  if (parts.length === 0) {
    return undefined;
  }
  return `Plannotator annotations: ${parts.join(", ")}.`;
}

export function formatPlanArchiveNote(
  artifact: PlanArtifact,
  action: "approve" | "revise",
  feedback?: string,
  sourceLabel = "计划归档页",
): string {
  const lines = [
    action === "approve" ? `### CI Agent ${sourceLabel}批准` : `### CI Agent ${sourceLabel}反馈`,
    "",
    `- Artifact: \`${artifact.id}\``,
    `- Plan hash: \`${artifact.planHash}\``,
    `- Source: ${sourceLabel}`,
  ];
  if (feedback) {
    lines.push("", "反馈：", "", feedback);
  }
  return markPlanActionNote(lines.join("\n"));
}

export function markPlanActionNote(body: string): string {
  return body.includes(PLAN_ACTION_COMMENT_MARKER)
    ? body
    : `${PLAN_ACTION_COMMENT_MARKER}\n${body}`;
}

export function syntheticPlanActionPayload(
  task: Task,
  command: Extract<SlashCommand, { kind: "plan" }>,
  noteId: string,
  user: NonNullable<GitLabWebhookPayload["user"]> = { username: "archive" },
): GitLabWebhookPayload {
  const base = {
    object_kind: "note",
    event_type: "note",
    user,
    project: projectPayloadFromRef(task.project),
    object_attributes: {
      id: noteId,
      note_id: noteId,
      note: command.action === "revise" ? `/plan revise ${command.feedback ?? ""}` : "/plan approve",
    },
  } satisfies GitLabWebhookPayload;
  if (task.mergeRequest) {
    return {
      ...base,
      merge_request: mergeRequestPayloadFromRef(task.mergeRequest),
      object_attributes: {
        ...base.object_attributes,
        noteable_type: "MergeRequest",
      },
    };
  }
  const issue = task.issue ?? { iid: 0 };
  return {
    ...base,
    issue: issuePayloadFromRef(issue),
    object_attributes: {
      ...base.object_attributes,
      noteable_type: "Issue",
    },
  };
}

export function projectPayloadFromRef(project: ProjectRef): NonNullable<GitLabWebhookPayload["project"]> {
  return {
    id: project.id,
    path_with_namespace: project.pathWithNamespace,
    web_url: project.webUrl,
    default_branch: project.defaultBranch,
  };
}

export function issuePayloadFromRef(issue: IssueRef): NonNullable<GitLabWebhookPayload["issue"]> {
  return {
    iid: issue.iid,
    title: issue.title,
    description: issue.description,
    state: issue.state,
    web_url: issue.webUrl,
  };
}

export function mergeRequestPayloadFromRef(
  mergeRequest: NonNullable<Task["mergeRequest"]>,
): NonNullable<GitLabWebhookPayload["merge_request"]> {
  return {
    iid: mergeRequest.iid,
    title: mergeRequest.title,
    source_branch: mergeRequest.sourceBranch,
    target_branch: mergeRequest.targetBranch,
    source: mergeRequest.sourceProject
      ? {
        id: mergeRequest.sourceProject.id,
        path_with_namespace: mergeRequest.sourceProject.pathWithNamespace,
        web_url: mergeRequest.sourceProject.webUrl,
        default_branch: mergeRequest.sourceProject.defaultBranch,
      }
      : undefined,
    target: mergeRequest.targetProject
      ? {
        id: mergeRequest.targetProject.id,
        path_with_namespace: mergeRequest.targetProject.pathWithNamespace,
        web_url: mergeRequest.targetProject.webUrl,
        default_branch: mergeRequest.targetProject.defaultBranch,
      }
      : undefined,
    web_url: mergeRequest.webUrl,
  };
}

export function renderPlanArchivePage(input: PlanArchiveDisplay & {
  artifact: PlanArtifact;
  task: Task;
  markdown: string;
  actions: PlanAction[];
  publicBaseUrl: string;
  archiveUrl: string;
  scriptNonce: string;
}): string {
  const artifact = input.artifact;
  const readOnly = isAgyIssuePlan(input.task);
  const implementation = artifact.implementationTaskId;
  const implementationUrl = implementation && isMergeRequestPlanArtifact(artifact)
    ? taskConsoleUrl(input.publicBaseUrl, implementation) : undefined;
  const targetTitle = isMergeRequestPlanArtifact(artifact)
    ? input.task.mergeRequest?.title
      ? `!${artifact.mergeRequestIid} ${input.task.mergeRequest.title}`
      : `!${artifact.mergeRequestIid}`
    : input.task.issue?.title
      ? `#${artifact.issueIid} ${input.task.issue.title}`
      : `#${artifact.issueIid}`;
  const canApprove = (artifact.approvalStatus === "PENDING" || artifact.approvalStatus === "APPROVED") &&
    !isPlanAnnotationPending(artifact);
  const actionUrl = `${input.archiveUrl.replace(/\/$/, "")}/actions`;
  const annotationUrl = planReviewUrl(artifact, input.publicBaseUrl);
  const proxyUrl = input.localAnnotationUnavailable
    ? buildLocalPlannotatorProxyUrl(input.publicBaseUrl, artifact.id)
    : undefined;
  const reviewUrl = proxyUrl && annotationUrl?.replace(/\/$/, "") === proxyUrl.replace(/\/$/, "")
    ? undefined
    : annotationUrl;
  const actionRows = input.actions.length === 0
    ? "<p class=\"muted\">No feedback or approval actions recorded yet.</p>"
    : `<ol>${input.actions.map((action) => [
        `<li>`,
        `<strong>${escapeHtml(action.action)}</strong>`,
        ` from ${escapeHtml(action.source)}`,
        action.actorUsername ? ` by ${action.actorProfileUrl
          ? `<a href="${escapeHtml(action.actorProfileUrl)}">${action.actorAvatarUrl ? `<img class="avatar" alt="" src="${escapeHtml(action.actorAvatarUrl)}" />` : ""}@${escapeHtml(action.actorUsername)}</a>`
          : `@${escapeHtml(action.actorUsername)}`}` : "",
        ` -> ${escapeHtml(action.resultStatus)}`,
        action.resultTaskId ? ` task ${escapeHtml(action.resultTaskId)}` : "",
        action.gitlabNoteId ? ` note ${escapeHtml(action.gitlabNoteId)}` : "",
        `<br /><time>${escapeHtml(action.createdAt)}</time>`,
        action.feedback ? `<pre>${escapeHtml(action.feedback)}</pre>` : "",
        `</li>`,
      ].join("")).join("")}</ol>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>CI Agent Plan Archive</title>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; color: #1f2937; background: #f6f8fb; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      header { padding: 20px 24px; border-bottom: 1px solid #d9e1ec; background: #ffffff; }
      main { width: min(1120px, calc(100vw - 32px)); margin: 20px auto 40px; display: grid; gap: 16px; }
      h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.2; letter-spacing: 0; color: #111827; }
      h2 { margin: 0 0 12px; font-size: 16px; letter-spacing: 0; color: #111827; }
      a { color: #0f766e; }
      section { min-width: 0; border: 1px solid #d9e1ec; border-radius: 8px; background: #ffffff; padding: 16px; }
      dl { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; margin: 0; font-size: 13px; }
      dt { color: #64748b; }
      dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
      pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; line-height: 1.55; }
      textarea { width: 100%; min-height: 100px; resize: vertical; border: 1px solid #cbd5e1; border-radius: 7px; padding: 10px; font: inherit; }
      button { height: 36px; border: 0; border-radius: 7px; padding: 0 12px; color: #ffffff; background: #0f766e; font-weight: 700; }
      button.secondary { background: #334155; }
      button:disabled { opacity: 0.45; cursor: not-allowed; }
      .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
      .muted { color: #64748b; }
      .banner { border-color: #99f6e4; background: #ecfdf5; color: #115e59; }
      .error { color: #b91c1c; }
      .avatar { width: 20px; height: 20px; margin-right: 4px; border-radius: 50%; vertical-align: middle; }
      ol { margin: 0; padding-left: 22px; display: grid; gap: 12px; }
      li pre { margin-top: 6px; padding: 8px; border-radius: 6px; background: #f8fafc; }
      .plan-markdown { line-height: 1.65; overflow-wrap: anywhere; }
      .plan-markdown h1, .plan-markdown h2, .plan-markdown h3 { margin: 24px 0 12px; line-height: 1.35; }
      .plan-markdown > :first-child { margin-top: 0; }
      .plan-markdown ol { display: block; }
      .plan-markdown li { margin: 4px 0; }
      .plan-markdown pre { margin: 16px 0; padding: 12px; background: #f8fafc; border: 1px solid #d9e1ec; border-radius: 6px; white-space: pre; overflow-x: auto; }
      .plan-markdown code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
      .plan-markdown table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: 16px 0; }
      .plan-markdown th, .plan-markdown td { min-width: 8rem; border: 1px solid #d9e1ec; padding: 8px 12px; text-align: left; }
      .plan-markdown th { background: #f8fafc; }
      .plan-markdown blockquote { margin: 16px 0; padding-left: 16px; border-left: 3px solid #cbd5e1; color: #64748b; }
    </style>
  </head>
  <body>
    <header>
      <h1>CI Agent Plan Archive</h1>
      <div class="muted">${escapeHtml(input.task.project.pathWithNamespace)} ${isMergeRequestPlanArtifact(artifact) ? "merge request" : "issue"} ${escapeHtml(targetTitle)}</div>
    </header>
    <main>
      ${readOnly ? '<section class="banner">AGY 只读计划 · Read-only plan. You can view or archive this plan. It cannot be revised, approved, or implemented.</section>' : input.localAnnotationUnavailable
        ? '<section class="banner">Interactive annotation is unavailable. The archived plan is shown below.</section>'
        : ""}
      <section>
        <h2>Status</h2>
        <dl>
          <dt>Artifact</dt><dd><code>${escapeHtml(artifact.id)}</code></dd>
          <dt>Plan hash</dt><dd><code>${escapeHtml(artifact.planHash)}</code></dd>
          ${readOnly ? `<dt>Status</dt><dd>${artifact.approvalStatus === "SUPERSEDED" ? "Archived" : "Read-only"}</dd>`
            : `<dt>Approval</dt><dd><code>${escapeHtml(artifact.approvalStatus)}</code></dd>`}
          <dt>Created</dt><dd>${escapeHtml(artifact.createdAt)}</dd>
          <dt>Archive</dt><dd><a href="${escapeHtml(input.archiveUrl)}">${escapeHtml(input.archiveUrl)}</a></dd>
          ${readOnly ? "" : `<dt>Review</dt><dd>${reviewUrl ? `<a href="${escapeHtml(reviewUrl)}">${escapeHtml(reviewUrl)}</a>`
            : input.localAnnotationUnavailable ? "Unavailable" : "generating"}</dd>
          <dt>Implementation</dt><dd>${implementationUrl && implementation
            ? `<a href="${escapeHtml(implementationUrl)}">${escapeHtml(implementation)}</a>`
            : implementation ? `<code>${escapeHtml(implementation)}</code>` : "not queued"}</dd>
          ${isMergeRequestPlanArtifact(artifact) ? "" : `<dt>Draft MR</dt><dd>${artifact.draftMergeRequestWebUrl ? `<a href="${escapeHtml(artifact.draftMergeRequestWebUrl)}">${escapeHtml(artifact.draftMergeRequestWebUrl)}</a>` : "not created"}</dd>`}`}
        </dl>
      </section>
      ${readOnly ? "" : `<section>
        <h2>Actions</h2>
        <textarea id="feedback" placeholder="Feedback for a revised plan"></textarea>
        <div class="actions">
          <button id="revise" type="button">Send Feedback</button>
          <button id="approve" class="secondary" type="button" ${canApprove ? "" : "disabled"}>Approve Plan</button>
          <span id="result" class="muted" role="status"></span>
        </div>
      </section>`}
      <section>
        <h2>History</h2>
        ${actionRows}
      </section>
      <section>
        <h2>Plan</h2>
        <article class="plan-markdown">${renderPlanArchiveMarkdown(input.markdown, input.archiveUrl)}</article>
        <details><summary>Markdown source</summary><pre>${escapeHtml(input.markdown)}</pre></details>
      </section>
    </main>
    <script nonce="${escapeHtml(input.scriptNonce)}">
      ${input.continued ? CLEAR_PLAN_WAIT : ""}
      ${readOnly ? "" : `const result = document.getElementById("result");
      const feedback = document.getElementById("feedback");
      async function submitAction(body) {
        result.textContent = "Submitting...";
        result.className = "muted";
        const response = await fetch("${escapeScriptString(actionUrl)}", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          result.textContent = data.error || "Action failed";
          result.className = "error";
          return;
        }
        result.textContent = "Submitted: " + (data.status || "ok") + (data.taskId ? " task " + data.taskId : "");
        window.setTimeout(() => location.reload(), 900);
      }
      document.getElementById("revise").addEventListener("click", () => {
        submitAction({ action: "revise", feedback: feedback.value });
      });
      document.getElementById("approve").addEventListener("click", () => {
        submitAction({ action: "approve" });
      });`}
    </script>
  </body>
</html>`;
}

function renderPlanArchiveMarkdown(markdown: string, archiveUrl: string): string {
  const safeUrl = (href: string): string | undefined => {
    try {
      const url = new URL(decodeHTMLAttribute(href), archiveUrl);
      return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : undefined;
    } catch {
      return undefined;
    }
  };
  // Agent-authored HTML stays text; URLs are canonicalized before entering attributes.
  // Images are never embedded: opening the archive must not make the reviewer's
  // browser fetch an attacker-chosen or internal address (!145 review). They
  // become ordinary links that only load when the reviewer chooses to.
  return new Marked({ renderer: {
    html({ text }) { return escapeHtml(text); },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const url = safeUrl(href);
      return url ? `<a href="${escapeHtml(url)}" rel="noreferrer"${title ? ` title="${escapeHtml(decodeHTMLAttribute(title))}"` : ""}>${text}</a>` : text;
    },
    image({ href, text }) {
      const url = safeUrl(href);
      const label = escapeHtml(decodeHTMLAttribute(text));
      return url && !url.startsWith("mailto:")
        ? `<a href="${escapeHtml(url)}" rel="noopener noreferrer">Image: ${label || escapeHtml(url)}</a>`
        : label;
    },
  } }).parse(markdown, { async: false });
}
