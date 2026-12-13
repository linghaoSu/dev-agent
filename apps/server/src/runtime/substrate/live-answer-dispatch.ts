import type { GitLabClient } from "@ci-agent/gitlab";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";
import type { Task } from "@ci-agent/shared";
import { credentialAuditToStoreInput, credentialUsedAuditRecord, type CredentialScopeGateRunner } from "../../credential-gate.ts";
import { mergeProviderResolvedPayload, providerResolvedFromTask } from "../../provider-config.ts";
import { renderPublicAskAnswer } from "../../reporter.ts";
import { publicMrQuestionFromTask } from "../../review-question/public-task.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import { providerPreResolvedFromTask } from "../../task-launch-request.ts";
import { processTaskRunOwner, releaseProcessClaimPatch } from "../../worker-support/misc.ts";
import type { postgresLiveAnswerAttempts } from "./live-answer-attempt.ts";
import { createNativeLiveAnswerWorker, nativeNoteScope, nativeTurnNoteDigest } from "./live-answer-worker.ts";
import type { NativeTurnPort } from "./session-turn-attachment.ts";

type Worker = Parameters<typeof createNativeLiveAnswerWorker>[0];
type Dependencies = Pick<Worker, "execute" | "authorize" | "projectPrompt" | "redact" | "register"> & {
  attempts: ReturnType<typeof postgresLiveAnswerAttempts>;
  turns: Pick<NativeTurnPort, "verify" | "read" | "finish">;
  gitlab: Pick<GitLabClient, "createMergeRequestNote">;
  gate: CredentialScopeGateRunner;
  store: Pick<TaskStore, "claimProcessTask" | "updateTaskIfStatusAndRunOwner" | "createAuditEvent">;
};

export function isNativeTurnTask(task: Task) {
  return task.trigger === "SESSION_ASK" && isPinnedSubstrateReview(task) &&
    (task.payload as Record<string, unknown>)[nativeTurnNoteDigest] !== undefined;
}

async function claim(task: Task, store: Dependencies["store"]) {
  const now = new Date();
  const runOwner = processTaskRunOwner();
  const claimed = await store.claimProcessTask({
    taskId: task.id, runOwner, now: now.toISOString(), claimUntil: new Date(now.getTime() + 240_000).toISOString(),
    workerPhase: "EXECUTING", substrateReview: true,
  });
  if (!claimed || claimed.runOwner !== runOwner) return;
  return { claimed, runOwner };
}

// A new process without the feature cannot recover a foreground approval.
// Reuse normal claim eligibility so an unexpired live owner is never displaced.
export async function suppressUnavailableTurn(task: Task, store: Dependencies["store"]) {
  const lease = await claim(task, store);
  if (lease) await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", lease.runOwner, {
    ...releaseProcessClaimPatch(), status: "FAILED", reportStatus: "SUPPRESSED",
    completedAt: new Date().toISOString(), errorMessage: "Approved terminal reply unavailable",
  });
}

/** Isolate this single-use path before ordinary workspace, transcript, queued
 * status and report handling. A stale or interrupted attempt cannot be resumed. */
export function createLiveAnswerDispatch(deps: Dependencies) {
  const { store, attempts, turns } = deps;
  const answer = createNativeLiveAnswerWorker({
    ...deps, reserve: attempts.reserve, live: attempts.live,
    async publishOnce(attempt, text, signal) {
      const { projectId, mergeRequestIid } = attempt.scope;
      const body = renderPublicAskAnswer(text);
      if (!body || signal.aborted || !await attempts.claimReply(attempt) || signal.aborted) return false;
      const posted = await deps.gitlab.createMergeRequestNote({ projectId, mergeRequestIid, body, signal });
      return /^[1-9][0-9]*$/.test(String(posted?.id));
    },
  });
  return async (task: Task, signal: AbortSignal, watch: (owner: string) => () => Promise<void>) => {
    if (!isNativeTurnTask(task) || signal.aborted) return;
    const lease = await claim(task, store);
    if (!lease) return;
    const { runOwner, claimed } = lease;
    const stop = watch(runOwner);
    let delivered = false;
    const scope = nativeNoteScope(claimed);
    try {
      const preflight = providerPreResolvedFromTask(claimed);
      const pin = publicMrQuestionFromTask(claimed);
      if (!scope || !isNativeTurnTask(claimed) || !pin?.liveSelection || claimed.statusNoteId ||
          task.status !== "PENDING" || providerResolvedFromTask(claimed) ||
          (claimed.payload as Record<string, unknown>).substrateTurnAttempt !== undefined ||
          preflight?.agent !== "codex" || preflight.method !== "oauth" || preflight.denied ||
          preflight.credentialId !== pin.credentialId || signal.aborted) return;
      const gate = await deps.gate({ task: claimed, retryCount: 0 });
      if (gate.kind !== "allowed") {
        if (gate.kind !== "skipped") await store.createAuditEvent(credentialAuditToStoreInput(gate.audit));
        return;
      }
      if (gate.resolution.ownerGitlabUserId !== pin.gitlabUserId || gate.resolution.credentialId !== pin.credentialId ||
          gate.resolution.method !== "oauth" || gate.attribution.credentialId !== pin.credentialId || signal.aborted) return;
      const payload = mergeProviderResolvedPayload(claimed.payload, { provider: "custom", gateway: "codex-native-oauth" },
        { model: CODEX_EVIDENCE_MODEL, credential: gate.attribution });
      // This is the last payload write. Reservation and publication append their own
      // markers atomically, never replace them from a stale Task snapshot.
      const saved = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { payload });
      if (!saved) return;
      await store.createAuditEvent(credentialAuditToStoreInput(
        credentialUsedAuditRecord({ task: saved, agent: "codex", credential: gate.attribution })));
      await answer(saved, runOwner, signal);
      delivered = true;
    } catch {
      // Do not copy the GitLab body, model answer or underlying error into Task.
    } finally {
      await stop();
      const terminal = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        ...releaseProcessClaimPatch(), completedAt: new Date().toISOString(),
        ...(delivered ? { status: "COMPLETED", reportStatus: "REPORTED" }
          : { status: "FAILED", reportStatus: "SUPPRESSED", errorMessage: "Approved terminal reply unavailable or unconfirmed" }),
      });
      if (terminal && scope) await turns.finish(scope);
    }
  };
}
