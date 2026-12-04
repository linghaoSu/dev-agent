import { GitLabRequestError } from "@ci-agent/gitlab";

// Moved unchanged from profile-backfill.ts (now modules/project-profile/backfill.ts) (project-profile-design §2.2.12
// 「GitLab 限流与出错」), plus a caller-chosen backoff.
const RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 30_000];
const RATE_LIMIT_DELAY_MS = 10_000;

/**
 * How long to wait before retrying this error, or `undefined` when it is not
 * worth retrying. `delaysMs` holds one pause per retry, so its length is the
 * number of retries.
 */
export function gitLabRetryDelay(error: unknown, attempt: number, delaysMs: readonly number[] = RETRY_DELAYS_MS): number | undefined {
  if (attempt >= delaysMs.length) return undefined;
  if (error instanceof GitLabRequestError) {
    if (error.statusCode === 429) return RATE_LIMIT_DELAY_MS;
    return [502, 503, 504].includes(error.statusCode) ? delaysMs[attempt] : undefined;
  }
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /timed out|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up/i.test(message) ? delaysMs[attempt] : undefined;
}

/**
 * The same GitLab reads, each retried on 429 (10 s), 502 / 503 / 504 and
 * network errors, pausing `delaysMs` between attempts (default 2, 8, 30 s:
 * up to 3 retries). Other errors pass straight through.
 */
export function withGitLabRetry<T extends object>(
  gitlab: T,
  options: {
    sleep?: (ms: number) => Promise<void>;
    /** `retry` lets a caller word its own line instead of `message`, which quotes the error text. */
    log?: (message: string, retry: { method: string; attempt: number; delayMs: number; error: unknown }) => void;
    delaysMs?: readonly number[];
  } = {},
): T {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return new Proxy(gitlab, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await (value as (...inner: unknown[]) => unknown).apply(target, args);
          } catch (error) {
            const delay = gitLabRetryDelay(error, attempt, options.delaysMs);
            if (delay === undefined) throw error;
            options.log?.(
              `GitLab ${String(property)} 失败（${error instanceof Error ? error.message.slice(0, 120) : String(error)}），${Math.round(delay / 1000)} 秒后重试（第 ${attempt + 1} 次）`,
              { method: String(property), attempt: attempt + 1, delayMs: delay, error },
            );
            await sleep(delay);
          }
        }
      };
    },
  });
}

/**
 * A short category for a retried error, safe for a task log: the HTTP status,
 * or the network failure keyword. Never the message itself, which may quote a
 * URL or response body.
 */
export function gitLabRetryErrorCategory(error: unknown): string {
  if (error instanceof GitLabRequestError) return `HTTP ${error.statusCode}`;
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return message.match(/timed out|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up/i)?.[0].toLowerCase() ?? "network error";
}
