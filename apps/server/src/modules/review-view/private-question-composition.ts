import { execFile } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../../config.ts";
import { resolveCredential, type CredentialResolverGitLab } from "../../credential-resolver.ts";
import type { GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import { runnerImageForAgent } from "../../runner-options.ts";
import type { TaskStore } from "../../store.ts";
import { postgresReviewViewQuestions } from "./ask-store-postgres.ts";
import { createDockerPrivateQuestionExecution } from "./docker-question-execution.ts";
import { createDockerPrivateQuestionProvider } from "./docker-question-provider.ts";
import { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import { createPrivateQuestionEvidenceReader } from "./question-evidence.ts";
import { postgresDockerPrivateQuestionGrants, postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

const exec = promisify(execFile);
async function inspectPrivateDockerImage(config: AppConfig, image: string) {
  const host = process.env.DOCKER_HOST;
  const context = process.env.DOCKER_CONTEXT;
  if (config.runnerBackend !== "docker" || (host && host !== "unix:///var/run/docker.sock") ||
      (context && context !== "default")) return;
  try {
    if (!(await lstat("/var/run/docker.sock")).isSocket() ||
        (await exec("docker", ["context", "show"], { timeout: 3000 })).stdout.trim() !== "default") return;
    const format = '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "io.dev-agent.private-question.responses"}}';
    const { stdout } = await exec("docker", ["--host", "unix:///var/run/docker.sock", "image", "inspect", "--format", format, "--", image],
      { timeout: 3000, env: { ...process.env, DOCKER_CONTEXT: undefined } });
    return /^(sha256:[0-9a-f]{64}) linux\/(?:arm64|amd64) 1$/.exec(stdout.trim())?.[1];
  } catch {
    return undefined;
  }
}

export async function composePrivateReviewQuestions(input: {
  db: Pick<PrismaClient, "$transaction" | "$queryRaw" | "$executeRaw">;
  axAvailable: boolean;
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId">;
  gitlab: Pick<GitLabAccessPort, "asUser" | "projectAccess">;
  docker?: { store: TaskStore; config: AppConfig; credentialGitLab: CredentialResolverGitLab; modelUpstream: ModelUpstream };
}) {
  const questions = postgresReviewViewQuestions(input.db);
  if (!input.userAuth.enabled) return { questions };
  const privateTasks = postgresPrivateQuestionTasks(input.db);
  const access = { userAuth: input.userAuth, gitlabForUser: input.gitlab.asUser, projectAccess: input.gitlab.projectAccess };
  const readEvidence = createPrivateQuestionEvidenceReader({ ...access, questions: privateTasks });
  const docker = input.docker;
  let dispatchDocker: ReturnType<typeof createDockerPrivateQuestionExecution> | undefined;
  let dockerAdmission;
  if (docker?.config.credentialsRoot) {
    const imageId = await inspectPrivateDockerImage(docker.config, runnerImageForAgent(docker.config, "codex"));
    const socketRoot = path.join(docker.config.workspaceRoot, ".private-questions");
    if (imageId && await mkdir(socketRoot, { recursive: true, mode: 0o700 }).then(() => true, () => false)
        && await realpath(socketRoot).catch(() => undefined) === socketRoot) {
      const info = await lstat(socketRoot).catch(() => undefined);
      if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700) {
        const grants = createDockerQuestionResponsesGrants({ ...access, getTask: id => docker.store.getTask(id),
          grants: postgresDockerPrivateQuestionGrants(input.db) });
        dispatchDocker = createDockerPrivateQuestionExecution({ ...access, ...docker, questions: privateTasks, grants, imageId, socketRoot,
          authorize: createDockerPrivateQuestionProvider({ ...access, ...docker, admissions: privateTasks }),
          receipts: postgresDockerPrivateQuestionReceipts(input.db) });
        dockerAdmission = {
          preferences: docker.store, create: privateTasks.createDocker,
          available: async () => await inspectPrivateDockerImage(docker.config, imageId) === imageId,
          resolveOwnerCredential: (scope: { gitlabUserId: number }, route: Parameters<typeof privateTasks.createDocker>[5]) =>
            resolveCredential({ agent: "codex", projectId: route.project.id, projectPath: route.project.pathWithNamespace,
              requireLiveAccess: true, gitlab: docker.credentialGitLab, agentAuthManagerUsers: docker.config.agentAuthManagerUsers,
              store: { listCredentialBindingsForTargets: async targets =>
                (await docker.store.listCredentialBindingsForTargets(targets)).filter(row => row.credential.ownerGitlabUserId === scope.gitlabUserId) },
            }),
        };
      }
    }
  }
  if (!input.axAvailable && !dispatchDocker) return { questions };
  return { questions, worker: { ...privateTasks, readEvidence, dispatchDocker }, privateTasks, docker: dockerAdmission };
}
