import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { type DockerPrivateEvidenceIdentity, DockerPrivateEvidenceFailedError, localPrivateDockerEngineId, removePrivateDockerQuestionAttempt, runDockerPrivateEvidence } from "@ci-agent/runner/src/docker-private-evidence.ts";

import { questionReads } from "./question-reads.ts";
import { buildPrivateReviewQuestionPrompt } from "../../review-question-prompt.ts";
import type { DispatchDockerPrivateQuestion } from "../../ports/review-view-question.ts";
import type { TaskStore } from "../../store.ts";
import { dispatchDockerPrivateQuestion } from "./docker-question-dispatch.ts";
import type { createDockerPrivateQuestionOAuth } from "./docker-question-oauth.ts";
import type { createDockerPrivateQuestionProvider } from "./docker-question-provider.ts";
import type { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";
import type { postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

export function createDockerPrivateQuestionExecution(deps: PrivateQuestionEvidenceAccess & {
  store: Pick<TaskStore, "getTask">;
  questions: Pick<ReturnType<typeof postgresPrivateQuestionTasks>,
    "readPendingDockerAdmission" | "claimPendingDockerAdmission" | "readClaimedDockerQuestion" | "failUnusableDockerAdmission" | "deferDockerIfFull">;
  authorize: ReturnType<typeof createDockerPrivateQuestionProvider>;
  nativeOAuth?: ReturnType<typeof createDockerPrivateQuestionOAuth>;
  grants: ReturnType<typeof createDockerQuestionResponsesGrants>;
  receipts: ReturnType<typeof postgresDockerPrivateQuestionReceipts>;
  socketRoot: string;
  imageId: string;
}): DispatchDockerPrivateQuestion {
  return async (task) => {
    if (!task.expiredRunOwner && task.projectCapacity &&
        await deps.questions.deferDockerIfFull(task.taskId, task.projectCapacity)) return "deferred";
    const root = deps.socketRoot;
    const info = await stat(root);
    if (!/^\/[A-Za-z0-9_./-]+$/.test(root) || await realpath(root) !== root || !info.isDirectory() ||
        (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.() || !/^sha256:[a-f0-9]{64}$/.test(deps.imageId)) {
      throw new Error("Private Docker question has no isolated runtime");
    }

    // The Task claim is persisted before a directory or an inert container exists.
    const attemptId = createHash("sha256").update(JSON.stringify([task.taskId, task.expiredRunOwner ?? task.runOwner])).digest("hex").slice(0, 32);
    const directory = path.join(root, attemptId);
    const engineId = await localPrivateDockerEngineId();
    const runtimeId = createHash("sha256").update(JSON.stringify([engineId, root])).digest("hex");
    if (task.expiredRunOwner) {
      const retained = await deps.receipts.readExpired(task.taskId, task.expiredRunOwner, runtimeId);
      if (!retained) return;
      const execution = retained.execution;
      if (execution !== null && (execution.backend !== "docker" || execution.taskId !== task.taskId ||
          execution.attemptId !== attemptId || execution.runOwner !== task.expiredRunOwner)) return "retained";
      if (!await removePrivateDockerQuestionAttempt(attemptId, execution?.containerId)) return "retained";
      await rm(directory, { recursive: true, force: true });
      const status = await deps.receipts.finishExpired(task.taskId, task.expiredRunOwner, runtimeId, execution);
      return status === "COMPLETED" ? "completed" : status === "FAILED" ? "failed" : "retained";
    }

    let stopWatching: (() => Promise<void>) | undefined;
    return dispatchDockerPrivateQuestion({
      ...task,
      admissions: {
        readPendingDockerAdmission: deps.questions.readPendingDockerAdmission,
        claimPendingDockerAdmission: (admission, owner, until) =>
          deps.questions.claimPendingDockerAdmission(admission, owner, until, runtimeId, task.projectCapacity),
      },
      onUnclaimed: admission => deps.questions.failUnusableDockerAdmission(task.taskId, admission),
      async authorize(admission, signal) {
        const native = admission.oauth
          ? await deps.nativeOAuth?.(admission, engineId, signal)
          : undefined;
        const createRelay = admission.oauth ? undefined : await deps.authorize(admission, signal);
        if (!native && !createRelay) return;
        return async (scope) => {
          stopWatching = task.watchClaim?.();
          const claimed = await deps.store.getTask(scope.taskId);
          const question = await deps.questions.readClaimedDockerQuestion(scope);
          if (!claimed || !question) return "retained" as const;
          const stillCurrent = async () => isDeepStrictEqual(await deps.questions.readClaimedDockerQuestion(scope), question);
          const evidence = await readAuthorizedPrivateQuestionEvidence(deps, {
            task: claimed, prompt: question, gitlabUserId: scope.gitlabUserId, selection: scope.selection, signal,
            stillCurrent,
          });
          if (evidence === undefined) return "retained" as const;
          const prompt = buildPrivateReviewQuestionPrompt(question, evidence);
          let bound: DockerPrivateEvidenceIdentity | undefined;
          const reads = questionReads(deps, scope, () => deps.store.getTask(scope.taskId),
            async () => !!bound && deps.grants.hasClaim(scope, bound), question);
          const relay = await createRelay?.(scope, deps.grants, signal, question.images, reads);
          if (!native && !relay) return "retained" as const;
          const socketPath = path.join(directory, "s");
          if (Buffer.byteLength(socketPath) > 107) return "retained" as const;
          const input: Parameters<typeof runDockerPrivateEvidence>[1] = {
            taskId: scope.taskId, attemptId, prompt,
            ...(native && question.images && { images: question.images }),
            timeoutMs: 120_000, signal, async claimContainer(identity) {
              if (!await deps.receipts.claim(scope, identity)) return false;
              bound = identity;
              return true;
            },
          };
          await mkdir(directory, { mode: 0o700 });
          const server = relay && createServer(relay.handle);
          try {
            let result;
            if (native) {
              result = await native(directory, deps.imageId, input, identity => deps.grants.hasClaim(scope, identity),
                (identity, bounded) => deps.grants.verifyClaim(scope, identity, bounded), reads);
            } else if (server && relay) {
              const listening = once(server, "listening");
              server.listen(socketPath);
              await listening;
              // Only the socket is mounted into the unprivileged container.
              await chmod(socketPath, 0o666);
              result = await runDockerPrivateEvidence({
                image: deps.imageId, dockerHost: "unix:///var/run/docker.sock", stateless: { socketPath, model: admission.model },
                authorizeResponses: relay.authorizeResponses,
              }, input);
            }
            if (!result) return "retained" as const;
            if (await deps.receipts.stage(scope, result.receipt, result.answer) &&
                await deps.receipts.settle(scope, result.receipt)) return "completed" as const;
          } catch (error) {
            // A runner failure is terminal only with its confirmed removal and an exact persisted claim.
            if (error instanceof DockerPrivateEvidenceFailedError) {
              const reason = error.timedOut ? "timeout" : relay?.modelHttpError ? "model_http" : undefined;
              if (await deps.receipts.fail(scope, error.receipt, reason)) return "failed" as const;
            }
          } finally {
            if (server) {
              server.closeAllConnections();
              await new Promise<void>(resolve => { server.close(() => resolve()); });
            }
            await rm(directory, { recursive: true, force: true });
          }
          return "retained" as const;
        };
      },
    }).finally(() => stopWatching?.());
  };
}
