import type { GitLabClient } from "@ci-agent/gitlab";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";
import type { ProjectRef } from "@ci-agent/shared";

import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { resolveCredential, type CredentialResolution, type CredentialResolverGitLab, type CredentialResolverStore } from "../../credential-resolver.ts";
import { readNativeCodexApiKey } from "../../credential-storage.ts";
import { hasReadScope } from "../../http/gitlab-user-auth.ts";
import type { DockerPrivateQuestionLaunch } from "../../ports/review-view-question.ts";
import { groupPathFromProjectPath, resolveRunPreference, type PreferenceResolverStore } from "../../preference-resolver.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";
import type { PrivateQuestionEvidenceAccess } from "./question-evidence.ts";

export interface PrivateQuestionApiKeyDeps {
  userAuth: PrivateQuestionEvidenceAccess["userAuth"];
  gitlabForUser: (user: Parameters<PrivateQuestionEvidenceAccess["gitlabForUser"]>[0]) =>
    ReturnType<PrivateQuestionEvidenceAccess["gitlabForUser"]> & Pick<GitLabClient, "getProject">;
  config: Pick<AppConfig, "credentialsRoot" | "agentAuthManagerUsers">;
  store: Pick<AgentCredentialStore, "getCredential"> & CredentialResolverStore;
  credentialGitLab: CredentialResolverGitLab;
  getAuthorization?(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
}

export function resolveQuestionCredential(deps: Pick<PrivateQuestionApiKeyDeps, "store" | "config" | "credentialGitLab">, project: ProjectRef) {
  return resolveCredential({ agent: "codex", projectId: project.id, projectPath: project.pathWithNamespace,
    requireLiveAccess: true, gitlab: deps.credentialGitLab, agentAuthManagerUsers: deps.config.agentAuthManagerUsers,
    store: deps.store,
  });
}

export async function privateQuestionProvider(chosen: CredentialResolution, store: PreferenceResolverStore,
  project: ProjectRef, allowNativeOAuth: boolean | undefined) {
  if (!chosen.ok) return;
  const credential = {
    credentialId: chosen.credentialId, credentialBindingId: chosen.bindingId,
    credentialOwnerGitlabUserId: chosen.ownerGitlabUserId,
  };
  if (allowNativeOAuth && chosen.method === "oauth") {
    return { model: CODEX_EVIDENCE_MODEL, ...credential, oauth: true as const };
  }
  if (chosen.method !== "apikey") return;
  const { model } = await resolveRunPreference({
    store, explicit: { agent: "codex" },
    scope: { projectId: String(project.id), groupPath: groupPathFromProjectPath(project.pathWithNamespace) },
  });
  if (model && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(model)) return { model, ...credential, oauth: false as const };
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

  async function upstreamAuthorization(binding: Parameters<typeof ownerCredential>[0] & { model: string; oauth?: boolean },
    signal?: AbortSignal) {
    if (!binding.oauth) return authorize(binding, signal);
    if (binding.model !== CODEX_EVIDENCE_MODEL || !deps.getAuthorization) return;
    const credential = await ownerCredential(binding, signal, "oauth");
    const auth = credential && await deps.getAuthorization(credential);
    const renewed = auth && await ownerCredential(binding, signal, "oauth");
    if (renewed && renewed.storageDir === credential?.storageDir) return auth;
  }

  return { authenticate, authorize, ownerCredential, upstreamAuthorization };
}
