import type { GitLabClient } from "@ci-agent/gitlab";

import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import {
  createCredentialResolverCache, resolveCredential, type CredentialResolverGitLab, type CredentialResolverStore,
} from "../../credential-resolver.ts";
import { readNativeCodexApiKey } from "../../credential-storage.ts";
import { hasReadScope } from "../../http/gitlab-user-auth.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { DockerPrivateQuestionAdmission } from "../../ports/review-view-question.ts";
import type { AgentCredentialStore, TaskStore } from "../../store.ts";
import { createDockerQuestionResponsesRelay } from "./docker-question-relay.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";
import type { DockerQuestionScope, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

const openAiResponses = new URL("https://api.openai.com/v1/responses");
type QuestionGrants = Parameters<typeof createDockerQuestionResponsesRelay>[0]["grants"];

export type DockerQuestionRelayFactory = (
  scope: DockerQuestionScope, grants: QuestionGrants, signal?: AbortSignal,
) => Promise<ReturnType<typeof createDockerQuestionResponsesRelay> | undefined>;

/** Authorization for one admitted API-key combination. The key stays in the host relay. */
export function createDockerPrivateQuestionProvider(deps: Omit<PrivateQuestionEvidenceAccess, "gitlabForUser"> & {
  gitlabForUser: (user: Parameters<PrivateQuestionEvidenceAccess["gitlabForUser"]>[0]) =>
    ReturnType<PrivateQuestionEvidenceAccess["gitlabForUser"]> & Pick<GitLabClient, "getProject">;
  config: Pick<AppConfig, "credentialsRoot" | "agentAuthManagerUsers">;
  store: Pick<TaskStore, "getTask"> & Pick<AgentCredentialStore, "getCredential"> & CredentialResolverStore;
  credentialGitLab: CredentialResolverGitLab;
  admissions: Pick<ReturnType<typeof postgresPrivateQuestionTasks>, "readPendingDockerAdmission">;
  modelUpstream: Pick<ModelUpstream, "fetch">;
}) {
  return async (admission: Readonly<DockerPrivateQuestionAdmission>, signal?: AbortSignal): Promise<DockerQuestionRelayFactory | undefined> => {
    const task = await deps.store.getTask(admission.taskId);
    if (!task?.privateReviewQuestion || task.project.id !== admission.selection.projectId) return;

    const authenticate = async (id: number) => {
      const user = await deps.userAuth.authenticateUserId(id);
      return user && Date.parse(user.accessTokenExpiresAt) > Date.now() ? user : undefined;
    };
    async function authorization(requestSignal?: AbortSignal) {
      requestSignal?.throwIfAborted();
      const user = await authenticate(admission.gitlabUserId);
      if (!user || user.id !== admission.gitlabUserId || !hasReadScope(user)) return;
      const currentProject = await deps.gitlabForUser(user).getProject(admission.selection.projectId).catch(() => undefined);
      if (currentProject?.id !== admission.selection.projectId || !currentProject.path_with_namespace) return;
      // A fresh cache keeps the regular resolver from falling back to stale access.
      const resolved = await resolveCredential({
        agent: "codex", projectId: admission.selection.projectId, projectPath: currentProject.path_with_namespace,
        explicitCredentialId: admission.credentialId, agentAuthManagerUsers: deps.config.agentAuthManagerUsers,
        store: deps.store, gitlab: deps.credentialGitLab, cache: createCredentialResolverCache(),
      });
      if (!resolved.ok || resolved.method !== "apikey" || resolved.ownerGitlabUserId !== admission.gitlabUserId ||
          resolved.credentialId !== admission.credentialId) return;
      const credential = await deps.store.getCredential(admission.credentialId);
      if (!credential || credential.ownerGitlabUserId !== admission.gitlabUserId || credential.agent !== "codex" ||
          credential.method !== "apikey" || credential.disabledReason) return;
      try {
        const key = await readNativeCodexApiKey(credentialServerDir(deps.config, credential.storageDir ?? credential.id));
        if (key && /^[!-~]{1,4096}$/.test(key)) return `Bearer ${key}`;
      } catch {
        // A missing or invalid private file is a refusal without logging the path or contents.
      }
    }

    const admissionIsCurrent = async () => {
      const current = await deps.admissions.readPendingDockerAdmission(admission.taskId);
      return current?.questionId === admission.questionId && current.gitlabUserId === admission.gitlabUserId &&
        current.credentialId === admission.credentialId && current.model === admission.model &&
        JSON.stringify(current.selection) === JSON.stringify(admission.selection);
    };
    if (!await admissionIsCurrent()) return;
    const access = { ...deps, userAuth: { authenticateUserId: authenticate } };
    const evidence = await readAuthorizedPrivateQuestionEvidence(access, {
      task, gitlabUserId: admission.gitlabUserId, selection: admission.selection, signal, stillCurrent: admissionIsCurrent,
    });
    if (evidence === undefined || !await authorization(signal)) return;

    return async (scope, grants, launchSignal) => {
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
        scope, grants, upstream: openAiResponses, stateless: { model: admission.model },
        upstreamAuthorization: authorization, fetchUpstream: deps.modelUpstream.fetch,
      });
    };
  };
}
