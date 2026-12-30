import { createHash, randomUUID } from "node:crypto";
import type { Task } from "@ci-agent/shared";
import type { ReviewModelUsage } from "./runtime/substrate/review-usage.ts";
import type { AuditEvent } from "./store.ts";

export type RequestOutcome = "processed" | "rejected" | "usage_missing" | "unconfirmed";
export type RequestGateway = "task_token" | "substrate_actor";
export type ModelRequestReceipt = {
  id: string;
  taskId: string;
  source: "system";
  detail: string;
  /** Ledger-only fields for a task response without a CLI completion. */
  interrupted?: Omit<ReviewModelUsage, "responseId"> & { credentialId: string };
} & ({ action: "model_request"; result: RequestOutcome } | { action: "model_dispatch"; result: "observed" });

export function interruptedUsageEvent(
  receipt: ModelRequestReceipt, usage: NonNullable<ModelRequestReceipt["interrupted"]>,
  project: Task["project"], trigger?: Task["triggerActor"], approval?: Task["approvalActor"],
) {
  return {
    logId: "docker-responses-" + receipt.id, frameIndex: 0, taskId: receipt.taskId,
    projectId: project.id, projectPath: project.pathWithNamespace, agent: "codex",
    triggerActorUsername: trigger?.username, usageActorGitlabUserId: (approval ?? trigger)?.gitlabUserId,
    timestamp: new Date().toISOString(), ...usage,
  };
}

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
  dispatchRef?: string | null,
): ModelRequestReceipt {
  const response = ("responseId" in outcome && outcome.responseId) || randomUUID();
  const id = createHash("sha256").update(JSON.stringify(["model_request", taskId, response])).digest("hex");
  return {
    id, taskId, action: "model_request", source: "system", result: outcome.result,
    detail: JSON.stringify({
      gateway, dispatchRef, durationMs: Math.max(0, Math.round(durationMs)),
      totalTokens: outcome.result === "processed" ? outcome.totalTokens : null,
      ...(outcome.result === "rejected" && { rateLimitRetryAt: outcome.rateLimitRetryAt }),
    }),
  };
}

/** Only usage_missing → processed. Replaying a response fills in its token
 * count, but cannot supply dispatch observations from the interrupted call. */
export function completedModelRequestDetail(previous: string | null | undefined, incoming: string): string {
  const prior = JSON.parse(previous ?? "{}")?.dispatchRef;
  if (prior === null) return incoming;
  const detail = JSON.parse(incoming);
  if (prior === undefined || detail.dispatchRef === undefined) delete detail.dispatchRef;
  else detail.dispatchRef = detail.dispatchRef === null ? prior : [prior, detail.dispatchRef];
  return JSON.stringify(detail);
}

export function usageTaskRef(task: Pick<Task, "id" | "project">) {
  return createHash("sha256").update(JSON.stringify(["usage", task.project.id, task.id])).digest("hex");
}

export function modelRequestEvidence(task: Task, events: AuditEvent[]) {
  return modelRequestSummary(task, events).requests;
}

/** A single inbound request can cause multiple dispatches, or expire before
 * the first dispatch. Neither changes the number of distinct response IDs. */
export function modelRequestSummary(task: Task, events: AuditEvent[]) {
  const expected = new Set<string>();
  const observed = new Set<string>();
  let retryCount = 0, expiredAuthorizationCount = 0, legacy = false;
  const requests = events.flatMap(event => {
    if (event.taskId !== task.id || event.projectId !== task.project.id || event.source !== "system" ||
        (event.action !== "model_request" && event.action !== "model_dispatch")) return [];
    let detail;
    try { detail = JSON.parse(event.detail ?? ""); } catch { return []; }
    if (detail?.gateway !== "task_token" && detail?.gateway !== "substrate_actor") return [];
    if (event.action === "model_dispatch") {
      if (event.result === "observed" && !observed.has(event.id) &&
          Number.isSafeInteger(detail.retryCount) && detail.retryCount >= 0 &&
          Number.isSafeInteger(detail.expiredAuthorizationCount) && detail.expiredAuthorizationCount >= 0) {
        observed.add(event.id);
        retryCount += detail.retryCount;
        expiredAuthorizationCount += detail.expiredAuthorizationCount;
      }
      return [];
    }
    if (!/^[a-f0-9]{64}$/.test(event.id) ||
        !["processed", "rejected", "usage_missing", "unconfirmed"].includes(event.result) ||
        !Number.isSafeInteger(detail.durationMs) || detail.durationMs < 0 ||
        (event.result === "processed" && (!Number.isSafeInteger(detail.totalTokens) || detail.totalTokens < 0))) return [];
    // null means an ordinary measured dispatch. Older receipts lack the field.
    if (typeof detail.dispatchRef === "string") expected.add(detail.dispatchRef);
    else if (Array.isArray(detail.dispatchRef)) {
      for (const ref of detail.dispatchRef) expected.add(ref);
    } else if (detail.dispatchRef !== null) legacy = true;
    const retryAt: unknown = detail.rateLimitRetryAt;
    const validTime = typeof retryAt === "string" && Number.isFinite(Date.parse(retryAt))
      && new Date(retryAt).toISOString() === retryAt;
    return [{
      requestRef: event.id, gateway: detail.gateway, outcome: event.result,
      durationMs: detail.durationMs, totalTokens: event.result === "processed" ? detail.totalTokens : null,
      ...(event.result === "rejected" && (retryAt === null || validTime) && { rateLimitRetryAt: retryAt }),
    }];
  });
  const complete = !legacy && (requests.length > 0 || observed.size > 0) && [...expected].every(id => observed.has(id));
  return { requests, retryCount: complete ? retryCount : null, expiredAuthorizationCount: complete ? expiredAuthorizationCount : null };
}
