import { hunkLines, type QuestionCitation, type ReviewViewDefinitionSource, type DiffFile, type DiffHunk, type ReviewViewCommentAnchor, type ReviewViewResponse } from "@ci-agent/shared";
import { ApiError } from "../../api.ts";
import { anchorLabel, anchorRows } from "./comments.ts";
import { hunkRange } from "./fold.ts";
import { filePath } from "./model.ts";

export interface QuestionRevision {
  headSha: string;
  baseSha: string;
  startSha: string;
  viewTaskId: string;
}

export interface QuestionSelection extends QuestionRevision {
  fileId: string;
  anchor: ReviewViewCommentAnchor;
  label: string;
  excerpt?: string;
  start?: number;
  end?: number;
}

export type QuestionReference = QuestionSelection | (QuestionRevision & { fileId: string; label: string; hunkId?: string });

export function questionReferenceKey(item: QuestionReference) {
  return JSON.stringify("anchor" in item ? [item.fileId, item.anchor, item.start, item.end] : [item.fileId, item.hunkId]);
}

export function questionFileReference(file: DiffFile, revision: QuestionRevision, hunk?: DiffHunk) {
  const label = filePath(file);
  return { ...revision, fileId: file.fileId, label,
    ...(hunk && { hunkId: hunk.hunkId, label: label + " " + hunkRange(hunk).trim() }) };
}

export interface QuestionAttempt {
  key: string;
  id: string;
}

export function questionAttempt(previous: QuestionAttempt | null, key: string): QuestionAttempt {
  if (previous?.key === key) return previous;

  // getRandomValues is also available when the console is served over HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  return { key, id };
}

export type QuestionVisibility = "private" | "review";
type QuestionPosition = Omit<QuestionRevision, "viewTaskId">;
export type ReviewQuestion = {
  id: string;
  conversationId?: string;
  visibility?: QuestionVisibility;
  readOnly?: boolean;
  viewTaskId?: string;
  waitingReason?: "project_capacity";
  admissionFailed?: boolean;
  failureReason?: "timeout" | "model_http" | "model_auth" | "model_key" | "model_limit" | "model_access";
  loginLabel?: string;
  rateLimitRetryAt?: string;
  question: string;
  replyToQuestionId?: string | null;
  canFollowUp?: boolean;
  canSteer?: boolean;
  fileIds?: string[];
  hunks?: Array<{ fileId: string; hunkId: string }>;
  attachmentCount?: number;
  answer: string | null;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  position: QuestionPosition;
} & ({
  scope: "review";
  selections?: never;
} | {
  scope?: "selection";
  fileId: string;
  anchor: ReviewViewCommentAnchor;
  selections?: Array<{ fileId: string; anchor: ReviewViewCommentAnchor; startColumn?: number; endColumn?: number; position?: QuestionPosition }>;
});

function sameQuestionSource(row: ReviewQuestion, revision: QuestionRevision) {
  const same = (position: ReviewQuestion["position"]) => position?.headSha === revision.headSha &&
    position.baseSha === revision.baseSha && position.startSha === revision.startSha;
  return (!row.viewTaskId || row.viewTaskId === revision.viewTaskId) && same(row.position) &&
    !row.selections?.some(item => item.position && !same(item.position));
}

// History is scoped to this view revision. Restore every reference or leave the draft untouched.
export function recoverQuestionSelections(row: ReviewQuestion, revision: QuestionRevision, files: ReadonlyMap<string, DiffFile>) {
  if (!sameQuestionSource(row, revision)) return;
  const items: QuestionReference[] = [];
  for (const fileId of row.fileIds ?? []) {
    const file = files.get(fileId);
    if (!file || file.binary) return;
    items.push(questionFileReference(file, revision));
  }
  for (const { fileId, hunkId } of row.hunks ?? []) {
    const file = files.get(fileId);
    const hunk = file?.hunks.find(item => item.hunkId === hunkId);
    if (!file || file.binary || !hunk) return;
    items.push(questionFileReference(file, revision, hunk));
  }
  if (row.scope === "review") return items;
  const references: NonNullable<ReviewQuestion["selections"]> = row.selections ?? [row];
  for (const { fileId, anchor, startColumn: start, endColumn: end } of references) {
    const file = files.get(fileId);
    const hunk = file?.hunks.find(h => h.hunkId === anchor.hunkId);
    const bounds = hunk && anchorRows(hunk, anchor);
    if (!hunk || !bounds || (anchor.endSide && anchor.endSide !== anchor.side)) return;
    const side = anchor.side === "old" ? "oldLine" : "newLine";
    const lines = hunkLines(hunk).slice(bounds[0], bounds[1] + 1).filter(line => line[side] !== undefined).map(line => line.text);
    if (lines.length !== (anchor.endLine ?? anchor.line) - anchor.line + 1) return;
    if (start !== undefined && end !== undefined) {
      lines[lines.length - 1] = lines[lines.length - 1]!.slice(0, end);
      lines[0] = lines[0]!.slice(start - 1);
    }
    items.push({ ...revision, fileId, anchor, start, end, excerpt: lines.join("\n"), label: questionAnchorLabel(file, fileId, anchor) });
  }
  return items.length ? items : undefined;
}

interface QuestionAvailability {
  currentUser: Pick<NonNullable<ReviewViewResponse["currentUser"]>, "username"> | null;
  view: Pick<ReviewViewResponse["view"], "headSha" | "viewTaskId" | "status">;
  diff?: Pick<NonNullable<ReviewViewResponse["diff"]>, "headSha" | "baseSha" | "startSha"> | null;
  capabilities: Pick<ReviewViewResponse["capabilities"], "comment" | "privateQuestions" | "privateQuestionHistory" | "reviewQuestionsReadOnly">;
}

export function questionRevision({ currentUser, view, diff, capabilities }: QuestionAvailability, archived = false): QuestionRevision | null {
  if (!currentUser || !diff || !view.viewTaskId || diff.headSha !== view.headSha) return null;
  if (archived ? !capabilities.privateQuestionHistory || (view.status !== "SUPERSEDED" && view.status !== "READY")
    : (!capabilities.privateQuestions && !capabilities.reviewQuestionsReadOnly) || view.status !== "READY") return null;
  return { headSha: view.headSha, baseSha: diff.baseSha, startSha: diff.startSha, viewTaskId: view.viewTaskId };
}

/** Only a React state key. Never persist private text, code or images in browser storage. */
export function questionDraftScope(viewer: string | undefined,
  view: Pick<ReviewViewResponse["view"], "projectId" | "mergeRequestIid" | "id">, revision: QuestionRevision | null) {
  return JSON.stringify([viewer, view.projectId, view.mergeRequestIid, view.id,
    revision?.headSha, revision?.baseSha, revision?.startSha, revision?.viewTaskId]);
}

// The API also returns 404 when GitLab no longer grants access to the project or MR.
export function questionAccessLost(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

function path(viewId: string): string {
  return `/api/review-views/${encodeURIComponent(viewId)}/questions`;
}

// Bind requests from a still-open view to the account that loaded it.
function viewerHeaders(viewer?: string): Record<string, string> {
  return viewer ? { "x-review-viewer": encodeURIComponent(viewer) } : {};
}

export async function readQuestionSource(viewId: string, citation: QuestionCitation, viewer?: string, range?: { start: number; end: number }) {
  const query = new URLSearchParams({ index: String(citation.index) });
  if (range) {
    query.set("start", String(range.start));
    query.set("end", String(range.end));
  }
  const url = path(viewId) + "/" + encodeURIComponent(citation.questionId) + "/source?" + query;
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", headers: viewerHeaders(viewer) });
  if (!response.ok) throw new ApiError(response.status, "无法读取引用的代码");
  return (await response.json() as { source: ReviewViewDefinitionSource }).source;
}

export async function listPrivateQuestions(viewId: string, signal?: AbortSignal, viewer?: string, before?: string, archived = false) {
  const params = new URLSearchParams();
  if (before) params.set("before", before);
  if (archived) params.set("history", "1");
  const url = path(viewId) + (params.size ? "?" + params : "");
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal, ...(viewer && { headers: viewerHeaders(viewer) }) });
  if (!response.ok) throw new ApiError(response.status, "无法读取智能问答");
  const { questions, canAskReview, nextBefore } = await response.json() as {
    questions: ReviewQuestion[]; canAskReview?: boolean; nextBefore?: string;
  };
  return { questions, canAskReview: canAskReview === true, ...(nextBefore && { nextBefore }) };
}

export function matchesPrivateQuestion(row: ReviewQuestion, query: string) {
  const key = query.trim().toLowerCase();
  return !key || row.question.toLowerCase().includes(key) || Boolean(row.answer?.toLowerCase().includes(key));
}

// These are authorized question snapshots, never partial provider output. Read
// through the last known message and any active turns before replacing the log.
export async function readQuestionHistory(viewId: string, revision: QuestionRevision, signal: AbortSignal, viewer: string | undefined,
  options: { through: string[]; stopped: ReadonlySet<string>; query: string; minimum: number; archived?: boolean; resumeOwn?: boolean }) {
  const pending = new Set(options.through);
  const rows = new Map<string, ReviewQuestion>();
  const cursors = new Set<string>();
  let nextBefore: string | undefined;
  let canAskReview = false;
  let matching = 0;
  let seekingOwner = options.resumeOwn;
  do {
    const page = await listPrivateQuestions(viewId, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), viewer, nextBefore, options.archived);
    signal.throwIfAborted();
    if (!nextBefore) canAskReview = page.canAskReview;
    for (const item of page.questions) {
      if (!sameQuestionSource(item, revision)) throw new ApiError(409, "审查版本已变化");
      const previous = rows.get(item.id);
      const cancelled = options.stopped.has(item.id) || previous?.status === "CANCELLED" || item.status === "CANCELLED";
      if (!cancelled && previous && !questionInProgress(previous)) continue;
      const row = cancelled ? { ...item, status: "CANCELLED" as const, canSteer: false, answer: null }
        : item.status === "COMPLETED" ? item : { ...item, answer: null };
      if (previous && matchesPrivateQuestion(previous, options.query)) matching--;
      if (matchesPrivateQuestion(row, options.query)) matching++;
      rows.set(item.id, row);
      if (!row.readOnly && (seekingOwner || pending.has(row.id))) {
        seekingOwner = false;
        if (row.status === "FAILED" && row.replyToQuestionId && !rows.has(row.replyToQuestionId)) pending.add(row.replyToQuestionId);
      }
      pending.delete(item.id);
    }
    nextBefore = page.nextBefore;
    if (!nextBefore) break;
    if (cursors.has(nextBefore)) throw new ApiError(502, "暂时无法续读智能问答");
    cursors.add(nextBefore);
  } while (seekingOwner || pending.size || matching < options.minimum);
  return { questions: [...rows.values()], canAskReview, hasMore: Boolean(nextBefore) };
}

export function questionInProgress(row: ReviewQuestion) {
  return row.status === "PENDING" || row.status === "RUNNING";
}

export async function setQuestionVisibility(viewId: string, questionId: string, visibility: QuestionVisibility, viewer?: string) {
  const response = await fetch(path(viewId) + "/" + encodeURIComponent(questionId) + "/visibility", {
    method: "POST", credentials: "same-origin", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json", ...viewerHeaders(viewer) }, body: JSON.stringify({ visibility }),
  });
  if (!response.ok) throw new ApiError(response.status, "无法更改会话可见性");
}

export async function cancelPrivateQuestion(viewId: string, questionId: string, viewer?: string): Promise<void> {
  const response = await fetch(path(viewId) + "/" + encodeURIComponent(questionId) + "/cancel", {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", ...viewerHeaders(viewer) }, body: "{}",
  });
  if (!response.ok) throw new ApiError(response.status, "无法中断回答");
}

export async function steerPrivateQuestion(viewId: string, questionId: string, revision: QuestionRevision,
  text: string, requestId: string, viewer?: string): Promise<void> {
  const { headSha, baseSha, startSha, viewTaskId } = revision;
  const response = await fetch(path(viewId) + "/" + encodeURIComponent(questionId) + "/steer", {
    method: "POST", credentials: "same-origin", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json", ...viewerHeaders(viewer) },
    body: JSON.stringify({ headSha, baseSha, startSha, viewTaskId, text, requestId }),
  });
  if (response.status !== 202) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(response.status, "无法确认引导", body?.error);
  }
}

export interface PrivateImage {
  mimeType: string;
  data: string;
}

export async function pastePrivateImages(current: PrivateImage[], files: File[]): Promise<PrivateImage[]> {
  const limit = 1024 * 1024;
  const size = current.reduce((n, image) => n + atob(image.data).length, 0);
  if (current.length + files.length > 4 || files.some(file => file.size > limit || !file.size) ||
    files.reduce((n, file) => n + file.size, size) > 2 * limit) throw new Error("最多 4 张图片，每张不超过 1 MiB，合计不超过 2 MiB。");
  if (files.some(file => !["image/png", "image/jpeg", "image/webp"].includes(file.type)))
    throw new Error("仅支持 PNG、JPEG 或 WebP 图片。");
  const incoming = await Promise.all(files.map(file => new Promise<PrivateImage>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ mimeType: file.type, data: String(reader.result).split(",")[1]! });
    reader.onerror = () => reject(new Error("无法读取图片，请重新粘贴。"));
    reader.readAsDataURL(file);
  })));
  return [...current, ...incoming];
}

export async function postPrivateQuestion(viewId: string, input: QuestionReference | QuestionReference[], question: string,
  requestId: string, context?: { viewer?: string; visibility?: QuestionVisibility; replyToQuestionId?: string; revision: QuestionRevision; images?: PrivateImage[] }): Promise<string> {
  const items = Array.isArray(input) ? input : [input];
  const lines = items.filter((item): item is QuestionSelection => "anchor" in item);
  const files = items.flatMap(item => "anchor" in item ? [] : [item]);
  const fileIds = files.filter(item => !item.hunkId).map(item => item.fileId);
  const hunks = files.flatMap(({ fileId, hunkId }) => hunkId ? [{ fileId, hunkId }] : []);
  const selection = lines[0];
  const version = context?.revision ?? items[0];
  if (!version || items.some(item => !sameQuestionRevision(item, version))) throw new Error("所选代码不在同一审查版本");
  const { headSha, baseSha, startSha, viewTaskId } = version;
  const target = !selection ? (context?.replyToQuestionId && !files.length ? {} : { scope: "review" }) : lines.length === 1 && selection.start === undefined
    ? { fileId: selection.fileId, anchor: selection.anchor } : {
      selections: lines.map(({ fileId, anchor, start, end }) => ({ fileId, anchor, startColumn: start, endColumn: end })),
    };
  const response = await fetch(path(viewId), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...viewerHeaders(context?.viewer) },
    body: JSON.stringify({ ...target, fileIds: fileIds.length ? fileIds : undefined, hunks: hunks.length ? hunks : undefined, headSha, baseSha, startSha, viewTaskId, question, requestId,
      visibility: context?.visibility, replyToQuestionId: context?.replyToQuestionId, images: context?.images?.length ? context.images : undefined }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(response.status, "无法提交智能问答", body?.error);
  }
  return ((await response.json()) as { id: string }).id;
}

export function questionAnchorLabel(file: Pick<DiffFile, "oldPath" | "newPath"> | undefined, fileId: string, anchor: ReviewViewCommentAnchor): string {
  const path = anchor.side === "old" ? file?.oldPath ?? file?.newPath : file?.newPath ?? file?.oldPath;
  return anchorLabel(path ?? fileId, anchor);
}

export function sameQuestionRevision(left: QuestionRevision, right: QuestionRevision | null): boolean {
  return right !== null && left.headSha === right.headSha && left.baseSha === right.baseSha &&
    left.startSha === right.startSha && left.viewTaskId === right.viewTaskId;
}
