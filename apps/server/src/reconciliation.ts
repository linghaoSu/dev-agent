import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";

import { CODEX_GATEWAY_HISTORY_LABEL } from "./runtime/docker/codex-history-dir.ts";
import { hasCommitsPublication } from "./runtime/substrate/rebase-publication.ts";
import type { AgentRunner } from "@ci-agent/runner";
import { INTERACTIVE_LOGIN_PURPOSE, INTERACTIVE_LOGIN_PURPOSE_LABEL } from "@ci-agent/runner";
import type { AppConfig } from "./config.ts";
import { buildRetainedContainerLabels } from "./retained-container.ts";
import { credentialIdFromLabels, RETAINED_CREDENTIAL_LABEL } from "./retained-credential-label.ts";
import {
  credentialAxisDestinations,
  credentialContainerDir,
  EMPTY_GITLAB_TOKEN_ENV,
  managedMountDestinations,
  runnerEnvForMergeRequest,
  runnerImageForAgent,
  runnerVolumeMounts,
} from "./runner-options.ts";
import {
  isTerminalStatusNoteRetry,
  needsTerminalStatusNoteRecovery,
  terminalStatusNoteFallbackReason,
  terminalStatusNotePendingMessage,
} from "./status-note.ts";
import type { TaskLogStore, TaskQueueStore, TaskStore } from "./store.ts";
import type { TaskQueueAdapter } from "./task-queue.ts";
import { workspaceContainerPathForMergeRequest } from "./workspace-container-path.ts";
import type { WorkspaceProvider } from "./workspace.ts";

export interface ReconcileOpenMergeRequestLifecyclesInput {
  store: TaskStore;
  /**
   * `containerLaunch` 以 Partial 追加而非必填：现有窄桩是裸对象字面量，改必填
   * 会让它们挂 typecheck，并逼每个桩补一个「永不该被调用」的方法。
   */
  runner: Pick<AgentRunner, "ensurePersistentContainer">
    & Partial<Pick<AgentRunner, "containerLaunch">>;
  config: AppConfig;
  workspaceProvider?: Pick<WorkspaceProvider, "configureLocalGitIdentity">;
  containersPendingRecovery?: ReadonlySet<string>;
  logger?: {
    info(msg: string): void;
    warn(obj: unknown, msg: string): void;
    /** 可选：窄桩可以不实现，整轮降级会回落到 warn。 */
    error?(obj: unknown, msg: string): void;
  };
}

export interface ReconcileReportRetriesInput {
  store: Pick<TaskQueueStore, "listRecoverableReportTasks" | "updateTask">;
  queue: Pick<TaskQueueAdapter, "enqueueReportRetry">;
  now?: Date;
}

export interface ReconcileProcessTasksInput {
  store: Pick<TaskQueueStore, "listRecoverableProcessTasks">;
  queue: Pick<TaskQueueAdapter, "enqueue">;
  now?: Date;
}

/**
 * Cap on the startup login-container sweep. This step runs on EVERY boot,
 * whether or not anyone uses interactive login, and `dockerCommand` settles
 * only when the child errors or exits — it has no timeout of its own. An
 * unresponsive daemon, an unmounted socket or a missing docker CLI would
 * therefore leave the promise pending forever, and since reconcile is awaited
 * serially before `listen`, the HTTP port would never open. try/catch cannot
 * catch a hang; a race is the only thing that bounds one.
 */
export const INTERACTIVE_LOGIN_RECONCILE_TIMEOUT_MS = 8_000;

/**
 * Reaps credential login containers (#82 P2-9) a previous process left behind.
 * Their expiry timers died with that process and `--rm` never fires, because
 * the login CLI sits waiting on a stdin nobody will write to again — so the
 * container holds a RW mount of a plaintext credential directory until
 * something removes it, and this is that something.
 *
 * Assumes a single server per docker host, as every other reconcile step
 * already does: the filter is the purpose label, not an instance identity, so
 * two servers sharing a host would reap each other's live logins.
 *
 * Never rejects and never hangs: a docker that will not answer `ps` must not
 * keep the HTTP listener down.
 */
export async function reconcileInteractiveLoginContainers({
  runner,
  timeoutMs = INTERACTIVE_LOGIN_RECONCILE_TIMEOUT_MS,
  onError,
}: {
  runner: Pick<AgentRunner, "removeContainersByLabel">;
  timeoutMs?: number;
  onError?: (error: unknown) => void;
}): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      runner.removeContainersByLabel(INTERACTIVE_LOGIN_PURPOSE_LABEL, INTERACTIVE_LOGIN_PURPOSE),
      new Promise<number>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Interactive login container cleanup timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    onError?.(error);
    return 0;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function reconcileOpenMergeRequestLifecycles({
  store,
  runner,
  config,
  workspaceProvider,
  containersPendingRecovery,
  logger,
}: ReconcileOpenMergeRequestLifecyclesInput): Promise<void> {
  const started = performance.now();
  const lifecycles = await store.listOpenMergeRequestLifecycles();
  const totals = { scan: performance.now() - started, labels: 0, identity: 0, container: 0 };
  async function timed<T>(stage: keyof typeof totals, operation: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await operation();
    } finally {
      totals[stage] += performance.now() - start;
    }
  }

  // Keep first-pass inspections ordered for the Docker outage threshold. Only
  // restore disjoint checkouts and containers in parallel, before HTTP listen.
  const batch: { container: string; workspace: string; run: () => Promise<void> }[] = [];
  const batchLimit = 3;
  async function flush() {
    const results = await Promise.allSettled(batch.splice(0).map(entry => entry.run()));
    // Wait for all siblings before propagating the first fatal error in list order.
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  // docker socket 常比 server 就绪得晚，读标签失败往往是批量的。逐条 fail-closed
  // 会让整轮所有 retained 容器都不被重建（attach 静默回落临时容器直到下次任务），
  // 所以连续 N 次抛错就判定为「docker 层不可用」，本轮其余容器不再读标签，按
  // 「无凭证标签、零凭证挂载」重建。
  const UNREADABLE_STREAK_LIMIT = 3;
  let unreadableStreak = 0;
  let degradedLabelRead = false;
  let skipped = 0;
  const staleImageDeferred: string[] = [];
  for (const lifecycle of lifecycles) {
    if (!lifecycle.containerId || !lifecycle.workspacePath) {
      continue;
    }
    // A receipt still needs Docker to verify the original Exec and container.
    // Reclaim owns decisions about this container until the task settles.
    if (containersPendingRecovery?.has(lifecycle.containerId)) continue;
    const checkout = () => lstat(join(lifecycle.workspacePath, ".git")).then(
      entry => entry.isDirectory() ? `${entry.dev}:${entry.ino}` : undefined,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      },
    );
    const warnMissingWorkspace = () => logger?.warn(
      { projectId: lifecycle.projectId, mergeRequestIid: lifecycle.mergeRequestIid },
      "Skipping retained container startup because its saved checkout is absent",
    );
    // The same Git directory may be reachable through different symlinks.
    const workspace = workspaceProvider ? await checkout() : resolve(lifecycle.workspacePath);
    if (!workspace) {
      warnMissingWorkspace();
      continue;
    }
    if (batch.some(entry => entry.container === lifecycle.containerId || entry.workspace === workspace)) {
      await flush();
    }
    const labels = degradedLabelRead
      ? { readable: true as const, credentialId: undefined, codexGateway: undefined }
      : await timed("labels", () => readCredentialLabel(runner, lifecycle.containerId, logger));
    if (!labels.readable && labels.threw) {
      unreadableStreak += 1;
      if (unreadableStreak >= UNREADABLE_STREAK_LIMIT) {
        degradedLabelRead = true;
        const degradeMessage = "retained 容器标签批量不可读，本轮其余容器按无凭证标签、零凭证挂载重建（docker 可能尚未就绪）";
        if (logger?.error) logger.error({ containerId: lifecycle.containerId }, degradeMessage);
        else logger?.warn({ containerId: lifecycle.containerId }, degradeMessage);
      }
    } else if (labels.readable) {
      unreadableStreak = 0;
    }
    if (!labels.readable) {
      // 读不到标签就不敢假定这个容器挂的是哪条凭证：fail-closed，跳过启动期重建。
      // 降级判定发生在本条之后：触发降级的那一条自己仍按 fail-closed 跳过，之后的
      // 容器才走降级口径。
      skipped += 1;
      logger?.warn(
        { containerId: lifecycle.containerId },
        "无法读取 retained 容器标签，启动期跳过该容器的重建（该 MR 的 attach 将回落临时容器）",
      );
      continue;
    }
    batch.push({
      container: lifecycle.containerId,
      workspace,
      run: () => restore(lifecycle, labels, checkout, warnMissingWorkspace),
    });
    if (batch.length === batchLimit) await flush();
  }
  await flush();
  logger?.info(`retained startup rows=${lifecycles.length} elapsedMs=${Math.round(performance.now() - started)} `
    + `scanMs=${Math.round(totals.scan)} labelsMs=${Math.round(totals.labels)} `
    + `identityMs=${Math.round(totals.identity)} containerMs=${Math.round(totals.container)}`);
  logger?.info(
    staleImageDeferred.length > 0
      ? `启动期跳过 ${staleImageDeferred.length} 个镜像过期的 retained 容器（保持原状），将在各自 MR 的下一个任务前重建: ${staleImageDeferred.join(", ")}`
      : "启动期跳过 0 个镜像过期的 retained 容器",
  );
  if (skipped > 0) {
    logger?.warn(
      { skipped },
      `本次启动期共跳过 ${skipped} 个 retained 容器（标签不可读），这些 MR 的 attach 将回落临时容器`,
    );
  }

  async function restore(
    lifecycle: (typeof lifecycles)[number],
    labels: Awaited<ReturnType<typeof readCredentialLabel>>,
    checkout: () => Promise<string | undefined>,
    warnMissingWorkspace: () => void,
  ) {
    let credentialId: string | undefined;
    let retainedCredential: Awaited<ReturnType<TaskStore["getCredential"]>>;
    if (labels.credentialId) {
      let credential;
      try {
        credential = await store.getCredential(labels.credentialId);
      } catch (error) {
        logger?.warn({ err: error, containerId: lifecycle.containerId }, "凭证查询失败，启动期跳过该容器的重建");
        return;
      }
      if (!credential || credential.disabledReason) {
        // 只是启动期不拉起：容器仍以 stopped 状态留在宿主、标签原样保留。凭证解禁
        // 后下次任务会直接 start 它。真正的停止/移除由凭证事件驱动清理负责。
        logger?.warn(
          { containerId: lifecycle.containerId, credentialId: labels.credentialId },
          "retained 容器绑定的凭证已停用或不存在，启动期不拉起该容器",
        );
        return;
      }
      // 标签必须原样写回：persistentContainerMismatchReason 逐键比对标签，少写一
      // 个键会把每个带凭证标签的容器判为 mismatch，每次重启全量重建。
      credentialId = labels.credentialId;
      retainedCredential = credential;
    }
    try {
      if (workspaceProvider) await timed("identity", () => workspaceProvider.configureLocalGitIdentity(lifecycle.workspacePath));
    } catch (error) {
      // A checkout can disappear between the marker check and spawning Git.
      if (await checkout()) throw error;
      warnMissingWorkspace();
      return;
    }
    const runnerImage = runnerImageForAgent(config, config.defaultAgent);
    const containerName = lifecycle.containerId;
    const creationLabels = buildRetainedContainerLabels({
      projectId: lifecycle.projectId,
      mergeRequestIid: lifecycle.mergeRequestIid,
      generation: lifecycle.generation,
      workspacePath: lifecycle.workspacePath,
      runnerImage,
    });
    await timed("container", () => runner.ensurePersistentContainer({
      containerName,
      agent: config.defaultAgent,
      runnerImage,
      workspaceHostPath: lifecycle.workspacePath,
      workspaceContainerPath: workspaceContainerPathForMergeRequest(lifecycle.projectId, lifecycle.mergeRequestIid),
      labels: {
        ...creationLabels,
        ...(credentialId ? { [RETAINED_CREDENTIAL_LABEL]: credentialId } : {}),
        ...(labels.codexGateway ? { [CODEX_GATEWAY_HISTORY_LABEL]: "true" } : {}),
      },
      // Replacements created before task credential resolution have no mounts.
      creationLabels,
      dockerNetwork: config.runnerDockerNetwork,
      env: { ...runnerEnvForMergeRequest(config), ...EMPTY_GITLAB_TOKEN_ENV },
      // 镜像 tag 是提交 SHA，每次部署都会让全部 retained 容器「镜像过期」。启动期
      // 若逐个 rm+create，慢盘上单个 docker rm 就要几十秒到数分钟，而这里在 listen
      // 之前等待执行完成——部署期间 HTTP 长时间不可用。所以过期容器原样保留（不 start、
      // 不删），由该 MR 的下一个任务按默认 recreate 口径重建（workspace 是宿主 bind
      // mount，重建不丢工作区）。其间 /session 会识别出过期镜像并回落临时容器。
      // 镜像一致但其他轴不一致（挂载、env、标签）仍照旧在启动期重建。
      staleImagePolicy: "defer",
      deferCredentialOwnedContainer: true,
      onStaleImageDeferred: () => {
        staleImageDeferred.push(containerName);
      },
      // Startup reconciliation never has a fresh probe, so it passes none and
      // expects no legacy-skill-pack mount. The managed destination makes a retained
      // container that still carries one (from a pre-restart available probe)
      // mismatch → recreate, instead of `docker start` blocking on a wedged
      // bind before the queue and HTTP listener even come up. The next
      // legacy-skill-pack task re-probes and re-adds the mount when healthy.
      // The managed destinations exclude retained containers that still
      // carry the removed design-source mounts.
      volumeMounts: [
        ...runnerVolumeMounts(config, { agent: config.defaultAgent }),
      ],
      managedMountDestinations: managedMountDestinations(config),
      // Startup may inspect a retained container before the next task resolves
      // its credential. Leave credential mount comparison to that task.
      ignoredMountDestinations: [
        "/run/ci-agent-tools",
        ...credentialAxisDestinations(config),
        ...(labels.codexGateway ? [`${credentialContainerDir("codex", config)}/sessions`] : []),
      ],
    }));
    if (credentialId && retainedCredential) {
      const actual = await timed("labels", () => readCredentialLabel(runner, containerName, logger));
      if (!actual.running || actual.credentialId !== credentialId) return;
      await store.createAuditEvent({
        action: "credential_used",
        source: "system",
        projectId: lifecycle.projectId,
        mergeRequestIid: lifecycle.mergeRequestIid,
        credentialId,
        result: JSON.stringify({
          origin: "container_label",
          ownerUsername: retainedCredential.ownerUsername,
          agent: retainedCredential.agent,
          method: retainedCredential.method,
        }),
      }).catch((error: unknown) => {
        logger?.warn({ err: error, containerId: lifecycle.containerId }, "写入 credential_used 审计失败");
      });
    }
  }
}

/**
 * 「容器已不存在」与「标签不可读」是两回事：前者可读（无标签 → 按旧方式重建），
 * 后者在 enforce 下必须跳过。老的窄桩没有 containerLaunch，按不可读处理。
 *
 * `threw` 区分这两种不可读：缺 containerLaunch 是静态形态（不计入批量降级计数），
 * 调用抛错才是 docker 抖动。
 */
async function readCredentialLabel(
  runner: ReconcileOpenMergeRequestLifecyclesInput["runner"],
  containerName: string,
  logger: ReconcileOpenMergeRequestLifecyclesInput["logger"],
): Promise<{ readable: boolean; threw?: boolean; credentialId?: string; codexGateway?: boolean; running?: boolean }> {
  const inspect = runner.containerLaunch;
  if (typeof inspect !== "function") return { readable: false };
  try {
    const actual = await inspect.call(runner, containerName);
    const credentialId = credentialIdFromLabels(actual?.labels);
    return { readable: true, running: actual?.running === true, ...(credentialId ? { credentialId } : {}),
      ...(actual?.labels?.[CODEX_GATEWAY_HISTORY_LABEL] === "true" ? { codexGateway: true } : {}) };
  } catch (error) {
    logger?.warn({ err: error, containerId: containerName }, "读取 retained 容器标签失败");
    return { readable: false, threw: true };
  }
}

export async function reconcileReportRetries({
  store,
  queue,
  now = new Date(),
}: ReconcileReportRetriesInput): Promise<void> {
  const tasks = await store.listRecoverableReportTasks();
  for (const task of tasks) {
    if (needsTerminalStatusNoteRecovery(task)) {
      await store.updateTask(task.id, {
        reportStatus: "PENDING",
        reportAttempts: 0,
        nextReportAt: undefined,
        lastReportError: terminalStatusNotePendingMessage(terminalStatusNoteFallbackReason(task)),
      });
      await queue.enqueueReportRetry(task.id, 0);
      continue;
    }
    if (!isReportableStatus(task.status) && !isTerminalStatusNoteRetry(task, isReportableStatus)) {
      await store.updateTask(task.id, invalidReportRetryPatch(task.status));
      continue;
    }
    if (task.reportStatus === "PENDING") {
      await queue.enqueueReportRetry(task.id, 0);
      continue;
    }
    if (!task.nextReportAt || (task.reportAttempts ?? 0) >= 3) {
      continue;
    }
    const nextReportAt = new Date(task.nextReportAt).getTime();
    if (!Number.isFinite(nextReportAt)) {
      continue;
    }
    await queue.enqueueReportRetry(task.id, Math.max(0, nextReportAt - now.getTime()));
  }
}

/** Recover retained Docker reports and confirmed commits reports on either backend.
 * The Worker checks the full publication, current authorization and remote branch again. */
export async function reconcileRetainedDockerReportRetries(
  db: Pick<PrismaClient, "$queryRaw">,
  queue: Pick<TaskQueueAdapter, "enqueueReportRetry">,
): Promise<void> {
  const due = await db.$queryRaw<Array<{ id: string }>>`
    SELECT t.id FROM "Task" t LEFT JOIN "DockerRetainedReviewTranscript" r ON r."taskId" = t.id
    WHERE t."reportAttempts" < 3
      AND ((t.status = 'COMPLETED' AND r.generation = t."reportableGeneration" AND r."headSha" = t."reportableHeadSha")
        OR (t.status = 'COMPLETED' AND t.trigger = 'CI_COMMITS' AND t."mergeRequestIid" IS NOT NULL AND NOT t."privateReviewQuestion"
          AND ((t."runOwner" IS NULL AND t."runClaimUntil" IS NULL) OR t."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))
          AND t."reportableGeneration" = t.generation AND t."reportableHeadSha" <> t."headSha"
          AND (CASE WHEN t."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
            THEN t."payloadJson"->'substrateRebasePublication' ELSE t."payloadJson"->'dockerCommitsPublication' END)
            @> jsonb_build_object('taskId', t.id, 'generation', t.generation, 'candidateSha', t."reportableHeadSha", 'published', true))
        OR (t.status = 'FAILED' AND t."dockerRetainedExecutionJson"->>'taskId' = t.id
          AND t."dockerRetainedExecutionJson"->>'headSha' = t."reportableHeadSha"
          AND t."dockerRetainedExecutionJson"#>>'{consumed,exitCode}' ~ '^[1-9][0-9]{0,2}$'))
      AND (t."reportStatus" = 'PENDING' OR
        (t."reportStatus" IN ('RETRY_SCHEDULED', 'SENDING')
          AND t."nextReportAt" <= (clock_timestamp() AT TIME ZONE 'UTC')))
    ORDER BY COALESCE(t."nextReportAt", t."completedAt", t."createdAt"), t.id
    LIMIT 100`;
  for (const { id } of due) await queue.enqueueReportRetry(id, 0, { recover: true });
}

export async function reconcileProcessTasks({
  store,
  queue,
  now = new Date(),
}: ReconcileProcessTasksInput): Promise<void> {
  const tasks = await store.listRecoverableProcessTasks(now.toISOString());
  for (const task of tasks) {
    const delayMs = processDelayMs(task.processAfter, now);
    await queue.enqueue(task.id, {
      delayMs,
      ...(task.status === "PENDING" && delayMs === 0 ? { recoverPending: true } : {}),
      ...(task.status === "RUNNING" && hasCommitsPublication(task) ? { recoverPublication: true } : {}),
    });
  }
}

/**
 * How often expired process claims are swept back into the queue.
 *
 * A claim lasts 30 minutes (PROCESS_TASK_CLAIM_TIMEOUT_MS), so this only has
 * to be short enough that a crashed worker's task resumes promptly rather than
 * at the next deploy.
 */
export const PROCESS_RECLAIM_INTERVAL_MS = 60_000;

export interface StartProcessTaskReclaimInput extends ReconcileProcessTasksInput {
  retainedDockerReports?: { db: Pick<PrismaClient, "$queryRaw">; queue: Pick<TaskQueueAdapter, "enqueueReportRetry"> };
  reapDockerReceipts?: () => Promise<void>;
  reapDockerCredentialReservations?: () => Promise<void>;
  reapSubstrateActorRuns?: () => Promise<void>;
  onError?: (error: unknown) => void;
}

/**
 * Periodically re-enqueues tasks whose worker claim has expired.
 *
 * `reconcileProcessTasks` ran only at startup, so a worker that died mid-run
 * left its task RUNNING with a lapsed `runClaimUntil` and nothing to pick it
 * up. Because same-MR work is mutually exclusive, that also blocked every
 * later task for the same merge request: observed on a previous review, where a review
 * sat in PREPARING for three hours with its claim expired after thirty
 * minutes, and the four newer reviews behind it never started.
 *
 * Claiming is itself guarded (`isClaimableForProcessRow` re-checks the lease
 * inside a serializable transaction), so re-enqueueing a task whose worker is
 * in fact alive is a no-op rather than a double run.
 */
export function startProcessTaskReclaim({
  store,
  queue,
  retainedDockerReports,
  reapDockerReceipts,
  reapDockerCredentialReservations,
  reapSubstrateActorRuns,
  onError,
}: StartProcessTaskReclaimInput): () => Promise<void> {
  let stopped = false;
  let pending: Promise<void> | undefined;
  const sweep = (): Promise<void> => {
    // Skips rather than queues: a slow sweep must not stack up behind itself.
    if (stopped || pending) {
      return pending ?? Promise.resolve();
    }
    pending = (async () => {
      const results = await Promise.allSettled([
        (async () => {
          try { await reapDockerCredentialReservations?.(); }
          finally { await reconcileProcessTasks({ store, queue }); }
        })(),
        retainedDockerReports && reconcileRetainedDockerReportRetries(retainedDockerReports.db, retainedDockerReports.queue),
        reapDockerReceipts?.(),
        (async () => reapSubstrateActorRuns?.())(),
      ]);
      for (const result of results) if (result.status === "rejected") onError?.(result.reason);
    })().finally(() => { pending = undefined; });
    return pending;
  };
  const timer = setInterval(() => {
    void sweep();
  }, PROCESS_RECLAIM_INTERVAL_MS);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
    return pending ?? Promise.resolve();
  };
}

export function reconcileTokenUsage(
  store: Pick<TaskLogStore, "backfillTokenUsage">,
): Promise<number> {
  return store.backfillTokenUsage();
}

function processDelayMs(processAfter: string | undefined, now: Date): number {
  if (!processAfter) {
    return 0;
  }
  const processAfterMs = new Date(processAfter).getTime();
  return Number.isFinite(processAfterMs) ? Math.max(0, processAfterMs - now.getTime()) : 0;
}

function isReportableStatus(status: string): boolean {
  return (
    status === "COMPLETED" ||
    status === "COMPLETED_WITH_POLICY_VIOLATION" ||
    status === "FAILED" ||
    status === "FAILED_POLICY" ||
    status === "BLOCKED_AUTH" ||
    status === "BLOCKED_CREDENTIAL_SCOPE"
  );
}

function invalidReportRetryPatch(status: string): {
  reportStatus: "FAILED_FINAL";
  nextReportAt: undefined;
  lastReportError: string;
} {
  return {
    reportStatus: "FAILED_FINAL",
    nextReportAt: undefined,
    lastReportError: `report retry skipped for non-reportable task status ${status}`,
  };
}
