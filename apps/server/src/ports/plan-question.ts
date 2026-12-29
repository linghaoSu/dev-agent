import type { AuthenticatedGitLabUser } from "../http/gitlab-user-auth.ts";

export type PlanQuestion = (input: {
  user: AuthenticatedGitLabUser;
  project: { id: number; pathWithNamespace: string };
  markdown: string;
  prompt: string;
  history: readonly { prompt: string; answer: string }[];
  signal: AbortSignal;
}) => Promise<string | undefined>;
