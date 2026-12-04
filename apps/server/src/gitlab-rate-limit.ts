/**
 * GitLab 请求限速器（project-profile-design §2.5.2 `PROFILE_SCAN_RPS`）：从 modules/project-profile/dependency-task.ts
 * 原样搬来（consolidation-plan-2026-11「P2 的 MR 拆分」P2-4），平台按速率构造限速的机器人客户端时用它
 * （module-ports.ts 的 asBot({ requestsPerSecond })）。
 */

/**
 * One limiter per process (project-profile-design §2.5.2 `PROFILE_SCAN_RPS`): every scan shares it,
 * and the GitLab client awaits it before each HTTP request, pages included.
 */
export function createRateLimiter(rps: number, now: () => number = Date.now, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))): () => Promise<void> {
  const interval = 1000 / Math.max(1, rps);
  let next = 0;
  return async () => {
    const current = now();
    const at = Math.max(current, next);
    next = at + interval;
    if (at > current) await sleep(at - current);
  };
}
