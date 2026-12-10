import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import type { DockerPrivateEvidenceIdentity } from "@ci-agent/runner/src/docker-private-evidence.ts";
import type { Task } from "@ci-agent/shared";

import { matchPrivateReviewQuestionPrompt } from "../../review-question-prompt.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";
import type { DockerQuestionScope, postgresDockerPrivateQuestionGrants } from "./question-task-postgres.ts";

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Only the dedicated Responses relay may consume this authorization. The
 * host selects the account and upstream; the grant itself confers neither. */
export function createDockerQuestionResponsesGrants(deps: PrivateQuestionEvidenceAccess & {
  getTask(taskId: string): Promise<Task | undefined>;
  grants: ReturnType<typeof postgresDockerPrivateQuestionGrants>;
}) {
  async function authorized(
    scope: DockerQuestionScope,
    identity: DockerPrivateEvidenceIdentity,
    signal?: AbortSignal,
    fingerprint?: string,
  ) {
    signal?.throwIfAborted();
    const binding = await deps.grants.load(scope, identity, fingerprint);
    if (!binding) return false;
    const task = await deps.getTask(scope.taskId);
    if (!task?.privateReviewQuestion || task.runOwner !== scope.runOwner) return false;
    const evidence = await readAuthorizedPrivateQuestionEvidence(deps, {
      task, selection: scope.selection, gitlabUserId: scope.gitlabUserId, signal,
      stillCurrent: async () => isDeepStrictEqual(await deps.grants.load(scope, identity, fingerprint), binding),
    });
    return evidence !== undefined && Boolean(matchPrivateReviewQuestionPrompt(binding, evidence, task.outputLocale, identity.inputSha256));
  }

  return {
    verifyClaim: authorized,
    async hasClaim(scope: DockerQuestionScope, identity: DockerPrivateEvidenceIdentity) {
      return Boolean(await deps.grants.load(scope, identity));
    },
    async authorize(scope: DockerQuestionScope, identity: DockerPrivateEvidenceIdentity, signal: AbortSignal) {
      if (!await authorized(scope, identity, signal)) return null;
      signal.throwIfAborted();
      const bearer = "dq1." + randomBytes(32).toString("base64url");
      const fingerprint = digest(bearer);
      if (!await deps.grants.issue(scope, identity, fingerprint)) return null;
      const revoke = async () => {
        if (!await deps.grants.revoke(scope, identity, fingerprint)) {
          throw new Error("Private question Responses grant revocation is unconfirmed");
        }
      };
      if (signal.aborted) {
        await revoke();
        signal.throwIfAborted();
      }
      return { bearer, revoke };
    },
    async verifyResponses(
      scope: DockerQuestionScope,
      identity: DockerPrivateEvidenceIdentity,
      bearer: string,
      signal?: AbortSignal,
    ) {
      if (!/^dq1\.[A-Za-z0-9_-]{43}$/.test(bearer)) return false;
      return authorized(scope, identity, signal, digest(bearer));
    },
  };
}
