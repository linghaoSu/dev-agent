import { rateLimitRetryAt, upstreamErrorRedactor } from "../../model-retry.ts";
import type { RetentionRule } from "../../ports/settings-retention.ts";
import type { ReviewViewAskSelection } from "./ask-selection.ts";

export type AskScope = { viewId: string; projectId: number; gitlabUserId: number };
export type AskStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
export type QuestionFailureReason = "timeout" | "model_http" | "model_auth" | "model_key" | "model_limit";
export type QuestionFailure = QuestionFailureReason | { modelFailure: "model_limit"; rateLimitRetryAt: string };

/** Only the relay's actual model response can diagnose credentials or rate limits. */
export function questionModelFailure(response: Response, oauth: boolean, request: Headers): QuestionFailure | undefined {
  if (response.redirected || response.status < 400 || response.status >= 600) return;
  if (response.status === 401) return oauth ? "model_auth" : "model_key";
  if (response.status === 429) {
    const key = request.get("authorization")?.replace(/^Bearer /i, "") ?? "";
    const retryAt = rateLimitRetryAt(response.headers, upstreamErrorRedactor(key, request.get("chatgpt-account-id") ?? undefined));
    return retryAt ? { modelFailure: "model_limit", rateLimitRetryAt: retryAt } : "model_limit";
  }
  return "model_http";
}

export const questionPageSize = 50;
export type AskWindow = {
  before?: string;
  includeShared?: boolean;
  peek?: boolean;
  id?: string;
  /** Read-only history of an older view. Supplied by the service from the live MR, never from a client. */
  liveHeadForHistory?: string;
};

export interface VisibleQuestion {
  conversationId?: string;
  shared?: boolean;
  readOnly?: boolean;
  waitingReason?: "project_capacity";
  admissionFailed?: boolean;
  failureReason?: QuestionFailureReason | null;
  rateLimitRetryAt?: string | null;
  canFollowUp?: boolean;
  canSteer?: boolean;
  id: string;
  question: string;
  answer: string | null;
  selection: ReviewViewAskSelection;
  status: AskStatus;
  createdAt: Date;
}

export interface ReviewViewQuestionStore {
  create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date): Promise<{ id: string } | undefined>;
  setShared(scope: AskScope, id: string, shared: boolean, liveHeadForHistory?: string): Promise<boolean>;
  listForOwner(scope: AskScope, window?: AskWindow): Promise<VisibleQuestion[]>;
  claim(scope: AskScope, id: string, runOwner: string, claimUntil: Date): Promise<Pick<VisibleQuestion, "question" | "selection"> | undefined>;
  settle(scope: AskScope, id: string, runOwner: string, result: { answer: string } | { failed: true }): Promise<boolean>;
  cancel(scope: AskScope, id: string): Promise<boolean>;
  retention: RetentionRule;
}

export class ReviewViewQuestionConflictError extends Error {}

export function validQuestion(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, text: string, expiresAt: Date) {
  return Boolean(text && text.length <= 4_000 && Number.isFinite(expiresAt.getTime()) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId) &&
    Number.isSafeInteger(scope.gitlabUserId) && scope.gitlabUserId > 0 &&
    scope.viewId === selection.viewId && scope.projectId === selection.projectId);
}
