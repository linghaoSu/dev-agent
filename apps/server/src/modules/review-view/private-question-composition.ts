import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { inspectPrivateDockerQuestionImage } from "@ci-agent/runner/src/docker-private-evidence.ts";
import type { PrismaClient } from "@prisma/client";

import { parseEncryptionKey } from "../../token-cipher.ts";
import { createNativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { ExecuteSubstratePrivateQuestion } from "../../ports/review-view-question.ts";
import { createSubstrateQuestionAccess } from "./substrate-question-access.ts";
import { createSubstrateQuestionDispatch } from "./substrate-question-dispatch.ts";
import { registerPrivateQuestionIntake } from "./substrate-question-intake.ts";
import { postgresSubstrateQuestions } from "./substrate-question-postgres.ts";
import { reviewViewConfig, type AppConfig } from "../../config.ts";
import { resolveCredential, type CredentialResolverGitLab } from "../../credential-resolver.ts";
import type { GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import { runnerImageForAgent } from "../../runner-options.ts";
import type { TaskStore } from "../../store.ts";
import { postgresReviewViewQuestions } from "./ask-store-postgres.ts";
import { createDockerPrivateQuestionExecution } from "./docker-question-execution.ts";
import { createDockerPrivateQuestionOAuth } from "./docker-question-oauth.ts";
import { createDockerPrivateQuestionProvider } from "./docker-question-provider.ts";
import { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import { privateQuestionCancellation, postgresDockerPrivateQuestionGrants, postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks, postgresQuestionActivity } from "./question-task-postgres.ts";

export async function composePrivateReviewQuestions(input: {
  db: PrismaClient;
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId">;
  gitlab: Pick<GitLabAccessPort, "asUser" | "projectAccess">;
  substrate?: {
    project: { id: number; pathWithNamespace: string };
    issuer: string;
    execute: ExecuteSubstratePrivateQuestion;
  };
  docker?: { store: TaskStore; config: AppConfig; credentialGitLab: CredentialResolverGitLab; modelUpstream: ModelUpstream;
    connectOAuth?: Parameters<typeof createDockerPrivateQuestionOAuth>[0]["connect"] };
}) {
  const questions = postgresReviewViewQuestions(input.db);
  if (!input.userAuth.enabled) return { questions };
  const imageKey = parseEncryptionKey(input.docker?.config.gitlabUserTokenEncryptionKey);
  const privateTasks = postgresPrivateQuestionTasks(input.db, imageKey);
  const cancel = privateQuestionCancellation(input.db);
  const access = {
    blobMaxBytes: input.docker && reviewViewConfig(input.docker.config).blobMaxBytes,
    activitySnapshot: postgresQuestionActivity(input.db), integrationParamPrefixes: input.docker?.config.integrationParamPrefixes,
    userAuth: input.userAuth, gitlabForUser: input.gitlab.asUser, projectAccess: input.gitlab.projectAccess,
  };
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
  if (docker?.config.runnerBackend === "docker" && docker.config.credentialsRoot && apiKey) {
    const imageId = await inspectPrivateDockerQuestionImage(runnerImageForAgent(docker.config, "codex"));
    const socketRoot = path.join(docker.config.workspaceRoot, ".private-questions");
    if (imageId && await mkdir(socketRoot, { recursive: true, mode: 0o700 }).then(() => true, () => false)
        && await realpath(socketRoot).catch(() => undefined) === socketRoot) {
      const info = await lstat(socketRoot).catch(() => undefined);
      if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700) {
        const allowNativeOAuth = !docker.config.serverEgressProxy &&
          !docker.config.codexExecutableHost &&
          await inspectPrivateDockerQuestionImage(imageId, true) === imageId;
        const grants = createDockerQuestionResponsesGrants({ ...access, getTask: id => docker.store.getTask(id),
          grants: postgresDockerPrivateQuestionGrants(input.db, imageKey) });
        dispatchDocker = createDockerPrivateQuestionExecution({ ...access, ...docker, questions: privateTasks, grants, imageId, socketRoot,
          authorize: createDockerPrivateQuestionProvider({ ...access, ...docker, admissions: privateTasks }),
          ...(allowNativeOAuth ? { nativeOAuth: createDockerPrivateQuestionOAuth({
            ...access, ...docker, db: input.db, connect: docker.connectOAuth,
          }) } : {}),
          receipts: postgresDockerPrivateQuestionReceipts(input.db) });
        dockerAdmission = {
          ...apiKey, allowNativeOAuth, create: privateTasks.createDocker, cancel,
          available: async () => await inspectPrivateDockerQuestionImage(imageId) === imageId,
        };
      }
    }
  }
  const native = input.substrate;
  if (!docker || !apiKey) return { questions };
  const readProducer = (id: string) => docker.store.getTask(id);
  if (!native || !docker.config.credentialsRoot) {
    if (!dispatchDocker || !dockerAdmission) return { questions };
    return { questions, worker: { dispatchDocker }, docker: dockerAdmission, native: { readProducer } };
  }
  const store = postgresSubstrateQuestions(input.db, native.project, imageKey);
  const getAuthorization = createNativeCodexModelAuthorization({
    config: docker.config, db: input.db, store: docker.store, fetcher: docker.modelUpstream.fetch,
  });
  const intake = {
    issuer: native.issuer,
    directions: store,
    store,
    access: createSubstrateQuestionAccess({ ...access, ...docker, getAuthorization }),
  };
  return {
    questions, docker: dockerAdmission,
    native: { readProducer, deployment: {
      project: native.project, direct: store.direct, cancel, admission: { ...apiKey, allowNativeOAuth: true, create: store.create },
    } },
    worker: { dispatchDocker, dispatchSubstrate: createSubstrateQuestionDispatch(store, native.execute) },
    register: (app: Parameters<typeof registerPrivateQuestionIntake>[0], key?: Parameters<typeof registerPrivateQuestionIntake>[2]) =>
      registerPrivateQuestionIntake(app, intake, key),
  };
}
