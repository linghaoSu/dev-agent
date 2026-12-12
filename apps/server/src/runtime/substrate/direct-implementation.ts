import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { ISSUE_PLANNED_IMPLEMENTATION_LABELS } from "../../config.ts";
import { issueAutomationLabels } from "../../worker-support/issue-plan.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import { isRecord } from "../../worker-support/misc.ts";
import { loadSubstrateApprovedImplementation, nativeApprovalBinding } from "./approved-implementation.ts";

export function isNativeDirectMr(task: Pick<Task, "trigger">) {
  return task.trigger === "SLASH_FIX" || task.trigger === "SLASH_BATCH";
}

export function directWriteBinding(task: Task) {
  const directActorId = task.triggerActor?.gitlabUserId;
  if (!directActorId || !Number.isSafeInteger(directActorId) || directActorId <= 0) {
    throw new Error("Native direct write requires its original GitLab user");
  }
  const payload = isRecord(task.payload) ? task.payload : undefined;
  if (isNativeDirectMr(task)) {
    const noPlan = payload?.["noPlan"];
    if (!task.mergeRequest || !task.generation || !task.headSha || task.approvalActor?.gitlabUserId !== directActorId
      || !isRecord(noPlan) || noPlan["generation"] !== task.generation || noPlan["headSha"] !== task.headSha
      || typeof noPlan["noteId"] !== "string" || !noPlan["noteId"]
      || (task.command?.kind !== "fix" && task.command?.kind !== "batch") || !task.command.noPlan
      || (task.command.kind === "fix") !== (task.trigger === "SLASH_FIX")) {
      throw new Error("Native direct fix requires the original no-plan command and revision");
    }
    return { directActorId, directNoteId: noPlan["noteId"] };
  }
  const automation = payload?.["issueAutomation"];
  if (task.trigger !== "ISSUE_PLANNED_IMPLEMENTATION" || !task.issue || task.mergeRequest || task.approvalActor
    || !isRecord(automation) || automation["intent"] !== "implementation"
    || !issueAutomationLabels(task).some(label => ISSUE_PLANNED_IMPLEMENTATION_LABELS.includes(label.toLowerCase()))) {
    throw new Error("Native direct Issue implementation requires its original planned label");
  }
  return { directActorId };
}

export function publicationBinding(task: Task) {
  return isNativeDirectMr(task) || task.trigger === "ISSUE_PLANNED_IMPLEMENTATION"
    ? directWriteBinding(task) : nativeApprovalBinding(task);
}

export type PublicationBinding = ReturnType<typeof publicationBinding>;

export async function loadPublicationScope(
  store: Parameters<typeof loadSubstrateApprovedImplementation>[0], id: string, owner: string,
  publishedHead?: string, expected?: PublicationBinding,
) {
  const task = await store.getTask(id);
  if (!task) throw new Error("Native publication lost the original task");
  const binding = publicationBinding(task);
  if (expected && !isDeepStrictEqual(expected, binding)) throw new Error("Native implementation no longer has the authorization bound to the candidate");
  if (!("directActorId" in binding)) return loadSubstrateApprovedImplementation(store, id, owner, publishedHead, binding);
  if (!isPinnedSubstrateReview(task) || task.status !== "RUNNING" || task.runOwner !== owner || !task.headSha
    || !(Date.parse(task.runClaimUntil ?? "") > Date.now())) throw new Error("Native direct publication lost its claim");
  if (task.mergeRequest) {
    const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation
      || (lifecycle.headSha !== task.headSha && (!publishedHead || lifecycle.headSha !== publishedHead))) {
      throw new Error("Native direct publication lost its original MR");
    }
  }
  return { task: { ...task, headSha: task.headSha }, kind: task.mergeRequest ? "merge-request" as const : "issue" as const,
    artifact: undefined };
}
