import type { PrismaClient } from "@prisma/client";

import type { GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import { postgresReviewViewQuestions } from "./ask-store-postgres.ts";
import { createPrivateQuestionEvidenceReader } from "./question-evidence.ts";
import { postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

export function composePrivateReviewQuestions(input: {
  db: Pick<PrismaClient, "$transaction" | "$queryRaw" | "$executeRaw">;
  axAvailable: boolean;
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId">;
  gitlab: Pick<GitLabAccessPort, "asUser" | "projectAccess">;
}) {
  const questions = postgresReviewViewQuestions(input.db);
  if (!input.axAvailable || !input.userAuth.enabled) return { questions };

  const privateTasks = postgresPrivateQuestionTasks(input.db);
  const readEvidence = createPrivateQuestionEvidenceReader({
    questions: privateTasks,
    userAuth: input.userAuth,
    gitlabForUser: (user) => input.gitlab.asUser(user),
    projectAccess: (user, projectId) => input.gitlab.projectAccess(user, projectId),
  });
  return { questions, worker: { ...privateTasks, readEvidence }, privateTasks };
}
