import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";
import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { NextQuestionPrompt } from "./question-reads.ts";
import type { ReviewQuestionImage } from "../../review-question-images.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { DockerPrivateQuestionAdmission } from "../../ports/review-view-question.ts";
import type { AgentCredentialRecord, TaskStore } from "../../store.ts";
import { createDockerQuestionResponsesRelay } from "./docker-question-relay.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";
import { createPrivateQuestionApiKeyAccess, type PrivateQuestionApiKeyDeps } from "./question-api-key.ts";
import type { DockerQuestionScope, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

const openAiResponses = new URL("https://api.openai.com/v1/responses");
type QuestionGrants = Parameters<typeof createDockerQuestionResponsesRelay>[0]["grants"];

export type DockerQuestionRelayFactory = (
  scope: DockerQuestionScope, grants: QuestionGrants, signal?: AbortSignal, images?: ReviewQuestionImage[], reads?: NextQuestionPrompt,
) => Promise<ReturnType<typeof createDockerQuestionResponsesRelay> | undefined>;

/** Both Codex credential methods stay in the host relay. */
export function createDockerPrivateQuestionProvider(deps: PrivateQuestionApiKeyDeps & {
  getAuthorization?(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
  projectAccess: PrivateQuestionEvidenceAccess["projectAccess"];
  store: Pick<TaskStore, "getTask">;
  admissions: Pick<ReturnType<typeof postgresPrivateQuestionTasks>, "readPendingDockerAdmission">;
  modelUpstream: Pick<ModelUpstream, "fetch">;
}) {
  const { authenticate, authorize, ownerCredential } = createPrivateQuestionApiKeyAccess(deps);
  return async (admission: Readonly<DockerPrivateQuestionAdmission>, signal?: AbortSignal): Promise<DockerQuestionRelayFactory | undefined> => {
    const task = await deps.store.getTask(admission.taskId);
    if (!task?.privateReviewQuestion || task.project.id !== admission.selection.projectId) return;

    const binding = {
      gitlabUserId: admission.gitlabUserId, projectId: admission.selection.projectId, credentialId: admission.credentialId,
      credentialBindingId: admission.credentialBindingId, credentialOwnerGitlabUserId: admission.credentialOwnerGitlabUserId,
    };
    const authorization = async (signal?: AbortSignal) => {
      if (!admission.oauth) return authorize(binding, signal);
      if (admission.model !== CODEX_EVIDENCE_MODEL || !deps.getAuthorization) return;
      const credential = await ownerCredential(binding, signal, "oauth");
      const auth = credential && await deps.getAuthorization(credential);
      const renewed = auth && await ownerCredential(binding, signal, "oauth");
      if (renewed && renewed.storageDir === credential?.storageDir) return auth;
    };

    const admissionIsCurrent = async () => {
      const current = await deps.admissions.readPendingDockerAdmission(admission.taskId);
      return current?.questionId === admission.questionId && current.gitlabUserId === admission.gitlabUserId &&
        current.credentialId === admission.credentialId && current.model === admission.model &&
        current.credentialBindingId === admission.credentialBindingId &&
        current.credentialOwnerGitlabUserId === admission.credentialOwnerGitlabUserId && current.oauth === admission.oauth &&
        JSON.stringify(current.selection) === JSON.stringify(admission.selection);
    };
    if (!await admissionIsCurrent()) return;
    const access = { ...deps, userAuth: { authenticateUserId: authenticate } };
    const evidence = await readAuthorizedPrivateQuestionEvidence(access, {
      task, gitlabUserId: admission.gitlabUserId, selection: admission.selection, signal, stillCurrent: admissionIsCurrent,
    });
    if (evidence === undefined || !await authorization(signal)) return;

    return async (scope, grants, launchSignal, images, reads) => {
      if (scope.taskId !== admission.taskId || scope.questionId !== admission.questionId ||
          scope.gitlabUserId !== admission.gitlabUserId || JSON.stringify(scope.selection) !== JSON.stringify(admission.selection)) return;
      const claimIsCurrent = async () => {
        const claimed = await deps.store.getTask(scope.taskId);
        return claimed?.status === "RUNNING" && claimed.runOwner === scope.runOwner &&
          Boolean(claimed.runClaimUntil && Date.parse(claimed.runClaimUntil) > Date.now());
      };
      const currentEvidence = await readAuthorizedPrivateQuestionEvidence(access, {
        task, gitlabUserId: scope.gitlabUserId, selection: scope.selection, signal: launchSignal, stillCurrent: claimIsCurrent,
      });
      if (currentEvidence === undefined || !await authorization(launchSignal)) return;
      return createDockerQuestionResponsesRelay({
        scope, grants, upstream: openAiResponses, stateless: { model: admission.model, images, reads, oauth: admission.oauth },
        upstreamAuthorization: authorization, fetchUpstream: deps.modelUpstream.fetch,
      });
    };
  };
}
