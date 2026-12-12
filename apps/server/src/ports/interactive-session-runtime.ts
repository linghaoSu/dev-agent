import type { InteractiveProcessHandle } from "@ci-agent/runner";
import type { RunnerCommandOptions } from "@ci-agent/runner/src/commands.ts";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { CredentialInjection } from "../credential-injection.ts";
import type { SessionGitCredentialGrant } from "../git-credential-grant.ts";
import type { AuthenticatedGitLabUser } from "../http/gitlab-user-auth.ts";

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
