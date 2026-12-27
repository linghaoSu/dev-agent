import { createHash, randomUUID } from "node:crypto";
import type { Task } from "@ci-agent/shared";
import type { AuditEvent } from "./store.ts";

export type RequestOutcome = "processed" | "rejected" | "usage_missing" | "unconfirmed";
export type RequestGateway = "task_token" | "substrate_actor";
export type ModelRequestReceipt = {
  id: string;
  taskId: string;
  source: "system";
  action: "model_request";
  result: RequestOutcome;
  detail: string;
};

/** One confirmed Responses ID per task. A rejected or unconfirmed attempt
 * without a response ID has its own server-issued identity. Never persist IDs
 * supplied in a prompt, provider error or unverified request header. */
export function modelRequestReceipt(
  taskId: string,
  gateway: RequestGateway,
  durationMs: number,
  outcome: { result: "processed"; responseId: string; totalTokens: number }
    | { result: "usage_missing"; responseId?: string }
    | { result: "unconfirmed" }
    | { result: "rejected"; rateLimitRetryAt?: string | null },
): ModelRequestReceipt {
  const response = ("responseId" in outcome && outcome.responseId) || randomUUID();
  const id = createHash("sha256").update(JSON.stringify(["model_request", taskId, response])).digest("hex");
  return {
    id, taskId, action: "model_request", source: "system", result: outcome.result,
    detail: JSON.stringify({
      gateway, durationMs: Math.max(0, Math.round(durationMs)),
      totalTokens: outcome.result === "processed" ? outcome.totalTokens : null,
      ...(outcome.result === "rejected" && { rateLimitRetryAt: outcome.rateLimitRetryAt }),
    }),
  };
}

export function usageTaskRef(task: Pick<Task, "id" | "project">) {
  return createHash("sha256").update(JSON.stringify(["usage", task.project.id, task.id])).digest("hex");
}

/** Project only fixed categories and counts. Never expose the raw audit row. */
export function modelRequestEvidence(task: Task, events: AuditEvent[]) {
  return events.flatMap(event => {
    if (event.taskId !== task.id || event.projectId !== task.project.id || event.action !== "model_request" ||
        event.source !== "system" || !/^[a-f0-9]{64}$/.test(event.id) ||
        !["processed", "rejected", "usage_missing", "unconfirmed"].includes(event.result)) return [];
    let detail;
    try { detail = JSON.parse(event.detail ?? ""); } catch { return []; }
    if ((detail?.gateway !== "task_token" && detail?.gateway !== "substrate_actor") ||
        !Number.isSafeInteger(detail.durationMs) || detail.durationMs < 0 ||
        (event.result === "processed" && (!Number.isSafeInteger(detail.totalTokens) || detail.totalTokens < 0))) return [];
    const retryAt: unknown = detail.rateLimitRetryAt;
    const validTime = typeof retryAt === "string" && Number.isFinite(Date.parse(retryAt))
      && new Date(retryAt).toISOString() === retryAt;
    return [{
      requestRef: event.id, gateway: detail.gateway, outcome: event.result,
      durationMs: detail.durationMs, totalTokens: event.result === "processed" ? detail.totalTokens : null,
      ...(event.result === "rejected" && (retryAt === null || validTime) && { rateLimitRetryAt: retryAt }),
    }];
  });
}
