import type { FastifyInstance } from "fastify";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { inspectPrivateDockerQuestionImage } from "@ci-agent/runner/src/docker-private-evidence.ts";
import type { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../../config.ts";
import { resolveCredential, type CredentialResolverGitLab } from "../../credential-resolver.ts";
import type { GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import { runnerImageForAgent } from "../../runner-options.ts";
import type { TaskStore } from "../../store.ts";
import { axPrivateQuestionResponsesPath, registerAxPrivateQuestionResponses } from "./http/ax-question-responses.ts";
import { postgresReviewViewQuestions } from "./ask-store-postgres.ts";
import { createDockerPrivateQuestionExecution } from "./docker-question-execution.ts";
import { createDockerPrivateQuestionOAuth } from "./docker-question-oauth.ts";
import { createDockerPrivateQuestionProvider } from "./docker-question-provider.ts";
import { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import { createPrivateQuestionEvidenceReader } from "./question-evidence.ts";
import { postgresAxPrivateQuestionGrants, postgresDockerPrivateQuestionGrants, postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

export async function composePrivateReviewQuestions(input: {
  db: PrismaClient;
  axAvailable: boolean;
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId">;
  gitlab: Pick<GitLabAccessPort, "asUser" | "projectAccess">;
  docker?: { store: TaskStore; config: AppConfig; credentialGitLab: CredentialResolverGitLab; modelUpstream: ModelUpstream;
    connectOAuth?: Parameters<typeof createDockerPrivateQuestionOAuth>[0]["connect"] };
}) {
  const questions = postgresReviewViewQuestions(input.db);
  if (!input.userAuth.enabled) return { questions };
  const privateTasks = postgresPrivateQuestionTasks(input.db);
  const access = { userAuth: input.userAuth, gitlabForUser: input.gitlab.asUser, projectAccess: input.gitlab.projectAccess };
  const readEvidence = createPrivateQuestionEvidenceReader({ ...access, questions: privateTasks });
  const docker = input.docker;
  let dispatchDocker: ReturnType<typeof createDockerPrivateQuestionExecution> | undefined;
  let dockerAdmission;
  const apiKey = docker && {
    preferences: docker.store,
    resolveOwnerCredential: (scope: { gitlabUserId: number }, route: Parameters<typeof privateTasks.createDocker>[5]) =>
      resolveCredential({ agent: "codex", projectId: route.project.id, projectPath: route.project.pathWithNamespace,
        requireLiveAccess: true, gitlab: docker.credentialGitLab, agentAuthManagerUsers: docker.config.agentAuthManagerUsers,
        store: { listCredentialBindingsForTargets: async targets =>
          (await docker.store.listCredentialBindingsForTargets(targets)).filter(row => row.credential.ownerGitlabUserId === scope.gitlabUserId) },
      }),
  };
  const axBase = docker?.config.publicBaseUrl && URL.canParse(docker.config.publicBaseUrl)
    ? new URL(docker.config.publicBaseUrl) : undefined;
  const axGrants = input.axAvailable && docker?.config.credentialsRoot && axBase &&
    ["https:", "http:"].includes(axBase.protocol) && !["localhost", "127.0.0.1", "[::1]"].includes(axBase.hostname)
    ? postgresAxPrivateQuestionGrants(input.db) : undefined;
  const axApiKey = docker && apiKey && axGrants ? {
    ...apiKey, create: privateTasks.createAxApiKey,
    register: (app: FastifyInstance) => registerAxPrivateQuestionResponses(app, { ...access, ...docker, grants: axGrants }),
  } : undefined;
  const axResponses = docker && axGrants ? {
    issue: axGrants.issue,
    endpoint: (taskId: string) => docker.config.publicBaseUrl!.replace(/\/$/, "") +
      axPrivateQuestionResponsesPath.replace(":taskId", encodeURIComponent(taskId)),
  } : undefined;
  if (docker?.config.runnerBackend === "docker" && docker.config.credentialsRoot && apiKey) {
    const imageId = await inspectPrivateDockerQuestionImage(runnerImageForAgent(docker.config, "codex"));
    const socketRoot = path.join(docker.config.workspaceRoot, ".private-questions");
    if (imageId && await mkdir(socketRoot, { recursive: true, mode: 0o700 }).then(() => true, () => false)
        && await realpath(socketRoot).catch(() => undefined) === socketRoot) {
      const info = await lstat(socketRoot).catch(() => undefined);
      if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700) {
        const allowNativeOAuth = !docker.config.taskControl && !docker.config.serverEgressProxy &&
          !docker.config.codexExecutableHost &&
          await inspectPrivateDockerQuestionImage(imageId, true) === imageId;
        const grants = createDockerQuestionResponsesGrants({ ...access, getTask: id => docker.store.getTask(id),
          grants: postgresDockerPrivateQuestionGrants(input.db) });
        dispatchDocker = createDockerPrivateQuestionExecution({ ...access, ...docker, questions: privateTasks, grants, imageId, socketRoot,
          authorize: createDockerPrivateQuestionProvider({ ...access, ...docker, admissions: privateTasks }),
          ...(allowNativeOAuth ? { nativeOAuth: createDockerPrivateQuestionOAuth({
            ...access, ...docker, db: input.db, connect: docker.connectOAuth,
          }) } : {}),
          receipts: postgresDockerPrivateQuestionReceipts(input.db) });
        dockerAdmission = {
          ...apiKey, allowNativeOAuth, create: privateTasks.createDocker,
          available: async () => await inspectPrivateDockerQuestionImage(imageId) === imageId,
        };
      }
    }
  }
  if (!input.axAvailable && !dispatchDocker) return { questions };
  return { questions, worker: { ...privateTasks, readEvidence, dispatchDocker, axResponses }, privateTasks, docker: dockerAdmission, axApiKey, axAvailable: input.axAvailable };
}
