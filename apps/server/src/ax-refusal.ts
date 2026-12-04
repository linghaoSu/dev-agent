/**
 * D-72 MR-4: an AX failure that retrying cannot change (a saved sandbox launch the configuration no longer matches, a
 * stage result that is gone, the deployment's public address, a credential no longer usable, a sealed route that cannot
 * be recovered). The Worker fails such a task at once instead of retaining it for recovery, when it has no unfinished
 * execution; with one it is retained as before and bounded by the retention limit (D-72 MR-3).
 *
 * `message` is the explanation the user reads (Chinese; the status note / GitLab report), so it carries no secret.
 * Thrown only on AX paths; a Docker task never sees it.
 */
export class AxDeterministicRefusalError extends Error {
  readonly code = "ax_deterministic_refusal";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AxDeterministicRefusalError";
  }
}

/**
 * The failure explanation for a refusal: its own text, ended as a sentence (a credential's `userMessage` and the technical
 * part in parentheses end without one), then whether its cleanup was confirmed. The suffix says to re-trigger, so a
 * refusal's own text only adds what to fix first.
 */
export function axDeterministicRefusalMessage(refusal: string, cleanupConfirmed: boolean): string {
  return refusal + (/[。！？.!?]$/.test(refusal) ? "" : "。") + (cleanupConfirmed ? "已释放占用，任务失败，请重新触发。"
    : "任务失败，请重新触发。远端执行或占用还没有确认释放，系统会自动重试清理。");
}

/** A refusal whose text is the user's explanation followed by the original technical message, for operators and logs. */
export function axRefusal(explanation: string, technical: string): AxDeterministicRefusalError {
  return new AxDeterministicRefusalError(`${explanation}（${technical}）`);
}

/** A confirmed worker-pool admission rejection before a Task's first execution. */
export class AxWorkerCapacityWaitError extends Error {
  constructor(cause?: unknown) {
    super("AX 当前没有可用 worker，任务尚未启动", { cause });
    this.name = "AxWorkerCapacityWaitError";
  }
}

export const AX_WORKER_CAPACITY_WAIT_KEY = "axWorkerCapacityWait";
export function readAxWorkerCapacityWait(payload: unknown): { deadlineMs: number; attempts: number } | undefined {
  const wait = (payload as { axWorkerCapacityWait?: { deadlineMs?: unknown; attempts?: unknown } } | undefined)?.axWorkerCapacityWait;
  if (!wait || typeof wait.deadlineMs !== "number" || !Number.isSafeInteger(wait.deadlineMs) || wait.deadlineMs <= 0 ||
      typeof wait.attempts !== "number" || !Number.isSafeInteger(wait.attempts) || wait.attempts < 1) return undefined;
  return { deadlineMs: wait.deadlineMs, attempts: wait.attempts };
}
