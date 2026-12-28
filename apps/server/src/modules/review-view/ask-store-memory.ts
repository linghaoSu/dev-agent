import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { TaskStore } from "../../store.ts";
import { questionPageSize, ReviewViewQuestionConflictError, validQuestion, type AskScope, type ReviewViewQuestionStore, type VisibleQuestion } from "./ask-store.ts";

interface StoredQuestion extends VisibleQuestion {
  scope: AskScope;
  conversationId: string;
  requestId: string;
  expiresAt: Date;
  run?: { owner: string; until: Date };
}

export function memoryReviewViewQuestions(views: Pick<TaskStore, "getReviewView" | "getMergeRequestLifecycle">, clock = () => new Date()): ReviewViewQuestionStore {
  const rows = new Map<string, StoredQuestion>();
  const shared = new Set<string>();
  async function current(scope: AskScope, liveHeadForHistory?: string) {
    const view = await views.getReviewView(scope.viewId);
    if (!view || view.projectId !== scope.projectId ||
        (view.status !== "READY" && !(liveHeadForHistory && view.status === "SUPERSEDED"))) return;
    const lifecycle = await views.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
    if (lifecycle?.status === "OPEN" && lifecycle.generation === view.generation &&
        lifecycle.headSha === (liveHeadForHistory ?? view.headSha)) return view;
  }
  function matches(row: StoredQuestion, scope: AskScope, view: Awaited<ReturnType<typeof current>>) {
    const { selection, expiresAt } = row;
    return view && isDeepStrictEqual(row.scope, scope) && expiresAt > clock() &&
      selection.iid === view.mergeRequestIid && selection.generation === view.generation &&
      selection.viewTaskId === view.viewTaskId && selection.position.headSha === view.headSha &&
      selection.position.startSha === view.startSha && selection.position.baseSha === view.baseSha;
  }
  async function find(scope: AskScope, id: string) {
    const view = await current(scope);
    const row = rows.get(id);
    if (row && matches(row, scope, view)) return row;
  }
  return {
    async create(scope, requestId, selection, question, expiresAt) {
      const text = question.trim();
      if (!validQuestion(scope, requestId, selection, text, expiresAt)) return;
      const view = await current(scope);
      const id = randomUUID();
      const parent = selection.replyToQuestionId ? await find(scope, selection.replyToQuestionId) : undefined;
      if (selection.replyToQuestionId && !parent) return;
      const row: StoredQuestion = {
        id, conversationId: parent?.conversationId ?? id, scope: { ...scope }, requestId, selection, question: text,
        answer: null, status: "PENDING", createdAt: clock(), expiresAt,
      };
      if (!matches(row, scope, view)) return;
      const existing = [...rows.values()].find(candidate => candidate.scope.viewId === scope.viewId &&
        candidate.scope.gitlabUserId === scope.gitlabUserId && candidate.requestId === requestId);
      if (existing) {
        if (!matches(existing, scope, view)) return;
        if (existing.question !== text || !isDeepStrictEqual(existing.selection, selection)) {
          throw new ReviewViewQuestionConflictError("requestId is already bound to a different question");
        }
        return { id: existing.id };
      }
      rows.set(row.id, structuredClone(row));
      if (!parent && selection.shareOnCreate) shared.add(id);
      return { id: row.id };
    },
    async setShared(scope, id, enabled, liveHeadForHistory) {
      const row = rows.get(id);
      if (!row || !matches(row, scope, await current(scope, liveHeadForHistory))) return false;
      if (enabled) shared.add(row.conversationId);
      else shared.delete(row.conversationId);
      return true;
    },
    async listForOwner(scope, { before, peek, id, liveHeadForHistory, includeShared } = {}) {
      const view = await current(scope, liveHeadForHistory);
      const ordered = [...rows.values()].filter(row => (!id || row.id === id) &&
        (row.scope.gitlabUserId === scope.gitlabUserId || (includeShared && shared.has(row.conversationId))) &&
        matches(row, { ...scope, gitlabUserId: row.scope.gitlabUserId }, view))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id));
      const start = before ? ordered.findIndex(row => row.id === before) + 1 : 0;
      if (before && !start) return [];
      return ordered.slice(start, start + questionPageSize + (peek ? 1 : 0))
        .map(({ id, conversationId, question, answer, selection, status, createdAt, scope: owner }) =>
          structuredClone({ id, conversationId, question, answer, selection, status, createdAt,
            shared: shared.has(conversationId), readOnly: owner.gitlabUserId !== scope.gitlabUserId }));
    },
    async claim(scope, id, owner, until) {
      const row = await find(scope, id);
      if (!row || row.status !== "PENDING" || !owner || !(until > clock())) return;
      row.status = "RUNNING";
      row.run = { owner, until: new Date(until) };
      return { question: row.question, selection: structuredClone(row.selection) };
    },
    async settle(scope, id, owner, result) {
      const answer = "answer" in result ? result.answer.trim() : null;
      const row = await find(scope, id);
      if ((answer !== null && (!answer || answer.length > 24_000)) ||
          !row || row.status !== "RUNNING" || row.run?.owner !== owner || !(row.run.until > clock())) return false;
      row.status = answer === null ? "FAILED" : "COMPLETED";
      row.answer = answer;
      row.run = undefined;
      return true;
    },
    async cancel(scope, id) {
      const row = await find(scope, id);
      if (!row || (row.status !== "PENDING" && row.status !== "RUNNING")) return false;
      row.status = "CANCELLED";
      row.run = undefined;
      return true;
    },
    retention: {
      key: "reviewView.questions",
      owner: "reviewView",
      async sweep() {
        const at = clock();
        let removed = 0;
        for (const row of rows.values()) {
          if (row.status === "RUNNING" && row.run && row.run.until <= at) {
            row.status = "FAILED";
            row.run = undefined;
          }
          const view = await views.getReviewView(row.scope.viewId);
          if (!view || view.status === "EXPIRED" || row.expiresAt <= at) {
            rows.delete(row.id);
            removed++;
          }
        }
        return { removed };
      },
    },
  };
}
