import type { InteractiveProcessHandle } from "@ci-agent/runner";
import type { RunnerCommandOptions } from "@ci-agent/runner/src/commands.ts";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { CredentialInjection } from "../credential-injection.ts";
import type { SessionGitCredentialGrant } from "../git-credential-grant.ts";
import type { AuthenticatedGitLabUser } from "../http/gitlab-user-auth.ts";
import type { AxLiveQuestionSelection } from "../review-question/public-task.ts";

export interface AxLiveQuestionScope extends AxLiveQuestionSelection {
  taskId: string;
  gitlabUserId: number;
  credentialId: string;
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
}

export interface AxLiveQuestionChannel {
  runOwner: string;
  /** The final assistant text, projected and redacted inside the owner channel. */
  answer(question: string, options: { stillAuthorized(): Promise<boolean>; signal: AbortSignal; projectPrompt?: string; outputLocale?: Task["outputLocale"] }): Promise<string>;
}

export interface InteractiveSessionLaunch {
  env: Record<string, string>;
  actualProvider?: "default" | "copilot" | "custom";
  proxyTokenHash?: string;
  renewableOAuth?: true;
  codexNativeOAuthGateway?: true;
  injection?: CredentialInjection;
  nativeMethod: "apiKey" | "oauth" | "unknown";
  command: Pick<RunnerCommandOptions, "executable" | "extraArgs" | "commandConfig">;
}

/** Attach to a session whose execution and output are owned by the runtime. */
export interface InteractiveSessionRuntime {
  liveQuestionChannel?(scope: AxLiveQuestionScope, signal?: AbortSignal): Promise<AxLiveQuestionChannel | undefined>;
  latestCompletedTurn?(taskId: string, sessionId: string, gitlabUserId: number): Promise<string | null | undefined>;
  recordGitCredentialRedemption?(grant: SessionGitCredentialGrant, token: string): Promise<boolean>;
  isGitCredentialGrantLive?(grant: SessionGitCredentialGrant): Promise<boolean>;
  readTerminalSize?(taskId: string, gitlabUserId: number, sessionId?: string): Promise<{ cols: number; rows: number } | undefined>;
  start(input: {
    task: Task;
    sessionId: string;
    user: AuthenticatedGitLabUser;
    signal: AbortSignal;
    resolveLaunch: () => Promise<InteractiveSessionLaunch>;
  }): Promise<{
    process: InteractiveProcessHandle;
    redactor: SecretRedactor;
    logsPersisted?: boolean;
    renewableOAuth?: true;
    /** Drain the local observer while retaining the session for reconnection. */
    detach?: () => Promise<void>;
  }>;
}
