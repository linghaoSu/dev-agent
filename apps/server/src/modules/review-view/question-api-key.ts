import type { GitLabClient } from "@ci-agent/gitlab";

import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { resolveCredential, type CredentialResolverGitLab, type CredentialResolverStore } from "../../credential-resolver.ts";
import { readNativeCodexApiKey } from "../../credential-storage.ts";
import { hasReadScope } from "../../http/gitlab-user-auth.ts";
import type { DockerPrivateQuestionLaunch } from "../../ports/review-view-question.ts";
import type { AgentCredentialStore } from "../../store.ts";
import type { PrivateQuestionEvidenceAccess } from "./question-evidence.ts";

export interface PrivateQuestionApiKeyDeps {
  userAuth: PrivateQuestionEvidenceAccess["userAuth"];
  gitlabForUser: (user: Parameters<PrivateQuestionEvidenceAccess["gitlabForUser"]>[0]) =>
    ReturnType<PrivateQuestionEvidenceAccess["gitlabForUser"]> & Pick<GitLabClient, "getProject">;
  config: Pick<AppConfig, "credentialsRoot" | "agentAuthManagerUsers">;
  store: Pick<AgentCredentialStore, "getCredential"> & CredentialResolverStore;
  credentialGitLab: CredentialResolverGitLab;
}

/** Validate the viewer and the credential's original binding at the model request boundary. */
export function createPrivateQuestionApiKeyAccess(deps: PrivateQuestionApiKeyDeps) {
  const authenticate = async (id: number) => {
    const user = await deps.userAuth.authenticateUserId(id);
    return user && Date.parse(user.accessTokenExpiresAt) > Date.now() ? user : undefined;
  };

  async function ownerCredential(binding: { gitlabUserId: number; projectId: number } &
    Pick<DockerPrivateQuestionLaunch, "credentialId" | "credentialBindingId" | "credentialOwnerGitlabUserId">,
    signal?: AbortSignal, method: "apikey" | "oauth" = "apikey") {
    const { gitlabUserId, projectId, credentialId } = binding;
    const ownerId = binding.credentialOwnerGitlabUserId ?? gitlabUserId;
    if (ownerId !== gitlabUserId && !binding.credentialBindingId) return;
    signal?.throwIfAborted();
    const user = await authenticate(gitlabUserId);
    if (!user || user.id !== gitlabUserId || !hasReadScope(user)) return;
    const project = await deps.gitlabForUser(user).getProject(projectId, signal).catch(() => undefined);
    if (project?.id !== projectId || !project.path_with_namespace) return;
    const resolved = await resolveCredential({
      agent: "codex", projectId, projectPath: project.path_with_namespace,
      explicitCredentialId: credentialId, onlyBindingId: binding.credentialBindingId ?? undefined,
      agentAuthManagerUsers: deps.config.agentAuthManagerUsers,
      store: deps.store, gitlab: deps.credentialGitLab, requireLiveAccess: true,
    });
    if (!resolved.ok || resolved.method !== method || resolved.ownerGitlabUserId !== ownerId ||
        resolved.credentialId !== credentialId) return;
    const credential = await deps.store.getCredential(credentialId);
    if (!credential || credential.ownerGitlabUserId !== ownerId || credential.agent !== "codex" ||
        credential.method !== method || credential.disabledReason) return;
    return credential;
  }

  async function authorize(binding: Parameters<typeof ownerCredential>[0], signal?: AbortSignal) {
    const credential = await ownerCredential(binding, signal);
    if (!credential) return;
    try {
      const key = await readNativeCodexApiKey(credentialServerDir(deps.config, credential.storageDir ?? credential.id));
      if (key && /^[!-~]{1,4096}$/.test(key)) return `Bearer ${key}`;
    } catch {
      // A missing or invalid private file is a refusal without logging the path or contents.
    }
  }

  return { authenticate, authorize, ownerCredential };
}
