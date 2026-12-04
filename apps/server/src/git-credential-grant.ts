import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import { runnerCallbackBaseUrl } from "./provider-config.ts";
import { decrypt, encrypt } from "./token-cipher.ts";

/**
 * A write task pushes as its actor with the actor's GitLab OAuth access token.
 * Those tokens live two hours and are refreshed (which also retires the old
 * one) whenever any path — the console, another task — notices they are close
 * to expiry. A token copied into the container at launch therefore can die
 * mid-run and the agent's `git push` fails with "HTTP Basic: Access denied".
 *
 * Instead the container gets a grant: an authenticated, encrypted
 * `{taskId, gitlabUserId, expiresAt}` that its git askpass exchanges at
 * `GIT_CREDENTIAL_PATH` for the actor's CURRENT token whenever git asks for a
 * password. Stateless on purpose — any server replica can verify it with the
 * shared OAuth encryption key, and no table or migration is needed. The grant
 * is only honoured while its task is RUNNING, so it dies with the run.
 */
export const GIT_CREDENTIAL_GRANT_PREFIX = "ci-agent-git-";
export const GIT_CREDENTIAL_PATH = "/proxy/git-credential";
/** Upper bound only; the RUNNING check is what actually ends a grant. */
export const GIT_CREDENTIAL_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

/** Env names avoid "TOKEN"/"KEY"/"SECRET" so agent CLIs that filter those keep passing them through. */
export const GIT_CREDENTIAL_URL_ENV = "CI_AGENT_GIT_CREDENTIAL_URL";
export const GIT_CREDENTIAL_GRANT_ENV = "CI_AGENT_GIT_CREDENTIAL_GRANT";

export interface GitCredentialGrant {
  taskId: string;
  gitlabUserId: number;
  /** The worker run the grant was issued to; a reclaimed task gets a new owner and the old grant dies. */
  runOwner: string;
}

interface GrantPayload extends GitCredentialGrant {
  v: 1;
  exp: number;
}

export function issueGitCredentialGrant(
  input: GitCredentialGrant & { now?: Date; ttlMs?: number },
  key: Buffer,
): string {
  const now = input.now ?? new Date();
  const payload: GrantPayload = {
    v: 1,
    taskId: input.taskId,
    gitlabUserId: input.gitlabUserId,
    runOwner: input.runOwner,
    exp: now.getTime() + (input.ttlMs ?? GIT_CREDENTIAL_GRANT_TTL_MS),
  };
  return `${GIT_CREDENTIAL_GRANT_PREFIX}${encrypt(JSON.stringify(payload), key)}`;
}

/** Unknown, tampered, malformed and expired all resolve to undefined. */
export function readGitCredentialGrant(
  candidate: string | undefined,
  key: Buffer,
  now: Date = new Date(),
): GitCredentialGrant | undefined {
  if (!candidate?.startsWith(GIT_CREDENTIAL_GRANT_PREFIX)) return undefined;
  let payload: Partial<GrantPayload>;
  try {
    payload = JSON.parse(decrypt(candidate.slice(GIT_CREDENTIAL_GRANT_PREFIX.length), key)) as Partial<GrantPayload>;
  } catch {
    return undefined;
  }
  if (
    typeof payload !== "object" || payload === null ||
    payload.v !== 1 ||
    typeof payload.taskId !== "string" || !payload.taskId ||
    typeof payload.gitlabUserId !== "number" || !Number.isInteger(payload.gitlabUserId) ||
    typeof payload.runOwner !== "string" || !payload.runOwner ||
    typeof payload.exp !== "number" || payload.exp <= now.getTime()
  ) {
    return undefined;
  }
  return { taskId: payload.taskId, gitlabUserId: payload.gitlabUserId, runOwner: payload.runOwner };
}

export function gitCredentialEnv(baseUrl: string, grant: string): Record<string, string> {
  return {
    [GIT_CREDENTIAL_URL_ENV]: `${baseUrl.replace(/\/$/, "")}${GIT_CREDENTIAL_PATH}`,
    [GIT_CREDENTIAL_GRANT_ENV]: grant,
  };
}

/**
 * The worker's `gitCredentialEnv` (index.ts hands it over as `userAuth.gitCredentialEnv`): a fresh grant for the run,
 * at the base URL that run reaches this server by. The worker passes the task it is launching; the route is read off
 * that task's record (provider-config.ts runnerCallbackBaseUrl), so a rollout AX run gets PUBLIC_BASE_URL (2.9).
 */
export function taskGitCredentialEnv(
  config: Pick<AppConfig, "publicBaseUrl" | "runnerBackend" | "axProjects">,
  key: Buffer,
): (grant: GitCredentialGrant, task: Pick<Task, "payload"> & Partial<Pick<Task, "runnerExecution">>) => Record<string, string> {
  return (grant, task) => gitCredentialEnv(runnerCallbackBaseUrl(config, task), issueGitCredentialGrant(grant, key));
}

/**
 * Hands every token the credential route serves to the runs of that user in
 * this process BEFORE the response leaves, so a token the container prints
 * right after fetching it is already in the run's redaction set. Runs on other
 * replicas still learn it from the worker's periodic re-read.
 */
export interface ActorTokenFeed {
  publish(gitlabUserId: number, token: string): void;
  subscribe(gitlabUserId: number, onToken: (token: string) => void): () => void;
}

export function createActorTokenFeed(): ActorTokenFeed {
  const listeners = new Map<number, Set<(token: string) => void>>();
  return {
    publish(gitlabUserId, token) {
      for (const listener of listeners.get(gitlabUserId) ?? []) listener(token);
    },
    subscribe(gitlabUserId, onToken) {
      const set = listeners.get(gitlabUserId) ?? new Set();
      set.add(onToken);
      listeners.set(gitlabUserId, set);
      return () => {
        set.delete(onToken);
        if (set.size === 0) listeners.delete(gitlabUserId);
      };
    },
  };
}
