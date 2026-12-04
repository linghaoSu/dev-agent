import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { DockerPrivateEvidenceFailedError, runDockerPrivateEvidence } from "@ci-agent/runner/src/docker-private-evidence.ts";

import { axMrAskEvidencePrompt } from "../../ax-mr-ask-readonly.ts";
import type { TaskStore } from "../../store.ts";
import { dispatchDockerPrivateQuestion } from "./docker-question-dispatch.ts";
import type { createDockerPrivateQuestionProvider } from "./docker-question-provider.ts";
import type { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";
import type { postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

export function createDockerPrivateQuestionExecution(deps: PrivateQuestionEvidenceAccess & {
  store: Pick<TaskStore, "getTask">;
  questions: Pick<ReturnType<typeof postgresPrivateQuestionTasks>,
    "readPendingDockerAdmission" | "claimPendingDockerAdmission" | "readClaimedDockerQuestion" | "failUnusableDockerAdmission">;
  authorize: ReturnType<typeof createDockerPrivateQuestionProvider>;
  grants: ReturnType<typeof createDockerQuestionResponsesGrants>;
  receipts: ReturnType<typeof postgresDockerPrivateQuestionReceipts>;
  socketRoot: string;
  imageId: string;
}) {
  return async (task: { taskId: string; runOwner: string; claimUntil: Date; signal?: AbortSignal;
    watchClaim?: () => () => Promise<void>; }) => {
    const root = deps.socketRoot;
    const info = await stat(root);
    if (!/^\/[A-Za-z0-9_./-]+$/.test(root) || await realpath(root) !== root || !info.isDirectory() ||
        (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.() || !/^sha256:[a-f0-9]{64}$/.test(deps.imageId)) {
      throw new Error("Private Docker question has no isolated runtime");
    }

    let stopWatching: (() => Promise<void>) | undefined;
    return dispatchDockerPrivateQuestion({
      ...task,
      admissions: deps.questions,
      onUnclaimed: admission => deps.questions.failUnusableDockerAdmission(admission),
      async authorize(admission, signal) {
        const createRelay = await deps.authorize(admission, signal);
        if (!createRelay) return;
        return async (scope) => {
          stopWatching = task.watchClaim?.();
          const claimed = await deps.store.getTask(scope.taskId);
          const question = await deps.questions.readClaimedDockerQuestion(scope);
          if (!claimed || !question) return "retained" as const;
          const evidence = await readAuthorizedPrivateQuestionEvidence(deps, {
            task: claimed, gitlabUserId: scope.gitlabUserId, selection: scope.selection, signal,
            stillCurrent: async () => (await deps.questions.readClaimedDockerQuestion(scope)) === question,
          });
          if (evidence === undefined) return "retained" as const;
          const relay = await createRelay(scope, deps.grants, signal);
          if (!relay) return "retained" as const;

          const directory = await mkdtemp(path.join(root, "question-"));
          const socketPath = path.join(directory, "responses.sock");
          const server = createServer(relay.handle);
          const listening = once(server, "listening");
          try {
            server.listen(socketPath);
            await listening;
            // Only the socket is mounted into the unprivileged container. The host directory stays private.
            await chmod(socketPath, 0o666);
            const result = await runDockerPrivateEvidence({
              image: deps.imageId, dockerHost: "unix:///var/run/docker.sock", stateless: { socketPath, model: admission.model },
              authorizeResponses: relay.authorizeResponses,
            }, {
              taskId: scope.taskId, attemptId: randomUUID(), prompt: axMrAskEvidencePrompt(question, evidence),
              timeoutMs: 45_000, signal, claimContainer: identity => deps.receipts.claim(scope, identity),
            });
            if (await deps.receipts.stage(scope, result.receipt, result.answer) &&
                await deps.receipts.settle(scope, result.receipt)) return "completed" as const;
          } catch (error) {
            // A runner failure is terminal only with its confirmed removal and an exact persisted claim.
            if (error instanceof DockerPrivateEvidenceFailedError && await deps.receipts.fail(scope, error.receipt)) {
              return "failed" as const;
            }
          } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => { server.close(() => resolve()); });
            await rm(directory, { recursive: true, force: true });
          }
          return "retained" as const;
        };
      },
    }).finally(() => stopWatching?.());
  };
}
