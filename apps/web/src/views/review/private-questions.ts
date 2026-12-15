import type { DiffFile, ReviewViewCommentAnchor, ReviewViewResponse } from "@ci-agent/shared";
import { ApiError } from "../../api.ts";
import { anchorLabel } from "./comments.ts";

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

interface ReviewQuestion {
  id: string;
  question: string;
  answer: string | null;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  fileId: string;
  anchor: ReviewViewCommentAnchor;
  position: Omit<QuestionRevision, "viewTaskId">;
  selections?: Array<{ fileId: string; anchor: ReviewViewCommentAnchor; startColumn?: number; endColumn?: number }>;
}

interface QuestionAvailability {
  currentUser: Pick<NonNullable<ReviewViewResponse["currentUser"]>, "username"> | null;
  view: Pick<ReviewViewResponse["view"], "headSha" | "viewTaskId" | "status">;
  diff?: Pick<NonNullable<ReviewViewResponse["diff"]>, "headSha" | "baseSha" | "startSha"> | null;
  capabilities: Pick<ReviewViewResponse["capabilities"], "comment" | "privateQuestions">;
}

export function questionRevision({ currentUser, view, diff, capabilities }: QuestionAvailability): QuestionRevision | null {
  if (!currentUser || !diff || !view.viewTaskId || view.status !== "READY" ||
      capabilities.privateQuestions !== true || diff.headSha !== view.headSha) return null;
  return { headSha: view.headSha, baseSha: diff.baseSha, startSha: diff.startSha, viewTaskId: view.viewTaskId };
}

function path(viewId: string): string {
  return `/api/review-views/${encodeURIComponent(viewId)}/questions`;
}

export async function listPrivateQuestions(viewId: string, signal?: AbortSignal): Promise<ReviewQuestion[]> {
  const response = await fetch(path(viewId), { credentials: "same-origin", cache: "no-store", signal });
  if (!response.ok) throw new ApiError(response.status, "无法读取私有提问");
  return ((await response.json()) as { questions: ReviewQuestion[] }).questions;
}

export async function postPrivateQuestion(viewId: string, input: QuestionSelection | QuestionSelection[], question: string, requestId: string): Promise<string> {
  const items = Array.isArray(input) ? input : [input];
  const selection = items[0];
  if (!selection || items.some(item => !sameQuestionRevision(item, selection))) throw new Error("所选代码不在同一审查版本");
  const { fileId, anchor, headSha, baseSha, startSha, viewTaskId } = selection;
  const target = items.length === 1 && selection.start === undefined ? { fileId, anchor } : {
    selections: items.map(({ fileId, anchor, start, end }) => ({ fileId, anchor, startColumn: start, endColumn: end })),
  };
  const response = await fetch(path(viewId), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target, headSha, baseSha, startSha, viewTaskId, question, requestId }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(response.status, "无法提交私有提问", body?.error);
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
