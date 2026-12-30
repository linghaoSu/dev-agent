import type { PromptLanguage } from "@ci-agent/shared";
import type { AuthenticatedGitLabUser } from "../http/gitlab-user-auth.ts";

export type PlanQuestion = (input: {
  taskId: string;
  user: AuthenticatedGitLabUser;
  project: { id: number; pathWithNamespace: string };
  markdown: string;
  prompt: string;
  promptLanguage?: PromptLanguage;
  history: readonly { prompt: string; answer: string }[];
  signal: AbortSignal;
}) => Promise<string | undefined>;
