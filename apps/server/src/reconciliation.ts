import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";

import { CODEX_GATEWAY_HISTORY_LABEL } from "./runtime/docker/codex-history-dir.ts";
import type { AgentRunner } from "@ci-agent/runner";
import { INTERACTIVE_LOGIN_PURPOSE, INTERACTIVE_LOGIN_PURPOSE_LABEL } from "@ci-agent/runner";
import type { AppConfig } from "./config.ts";
import type { CredentialInjection } from "./credential-injection.ts";
import { buildRetainedContainerLabels } from "./retained-container.ts";
import { credentialIdFromLabels } from "./retained-credential-label.ts";
import {
  artifactVolumeMounts,
  credentialAxisDestinations,
  credentialContainerDir,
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
  const lifecycles = await store.listOpenMergeRequestLifecycles();
  // enforce 下对账对凭证轴不作任何主张：接线（字段存在）但 hostDir 为空 → 零条凭证
  // 挂载、零个凭证目录变量。配合下面的 ignored* 两项，「容器该挂哪条凭证」完全由
  // 下一次任务决定；万一容器真的不存在而由对账新建，它也不会带上任何全局凭证材料。
  const credentialLessInjection = {
    credentialId: "", agent: config.defaultAgent, method: "apikey",
  } satisfies CredentialInjection;
  // docker socket 常比 server 就绪得晚，读标签失败往往是批量的。逐条 fail-closed
  // 会让整轮所有 retained 容器都不被重建（attach 静默回落临时容器直到下次任务），
  // 所以连续 N 次抛错就判定为「docker 层不可用」，本轮其余容器不再读标签，按
  // 「无凭证标签」重建（仍是上面的零凭证挂载口径）。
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
    const workspaceMissing = () => lstat(join(lifecycle.workspacePath, ".git")).then(
      entry => !entry.isDirectory(),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
        throw error;
      },
    );
    const warnMissingWorkspace = () => logger?.warn(
      { projectId: lifecycle.projectId, mergeRequestIid: lifecycle.mergeRequestIid },
      "Skipping retained container startup because its saved checkout is absent",
    );
    if (workspaceProvider && await workspaceMissing()) {
      warnMissingWorkspace();
      continue;
    }
    const labels = degradedLabelRead
      ? { readable: true as const, credentialId: undefined, codexGateway: undefined }
      : await readCredentialLabel(runner, lifecycle.containerId, logger);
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
    let credentialId: string | undefined;
    let retainedCredential: Awaited<ReturnType<TaskStore["getCredential"]>>;
    if (labels.credentialId) {
      let credential;
      try {
        credential = await store.getCredential(labels.credentialId);
      } catch (error) {
        logger?.warn({ err: error, containerId: lifecycle.containerId }, "凭证查询失败，启动期跳过该容器的重建");
        continue;
      }
      if (!credential || credential.disabledReason) {
        // 只是启动期不拉起：容器仍以 stopped 状态留在宿主、标签原样保留。凭证解禁
        // 后下次任务会直接 start 它。真正的停止/移除由凭证事件驱动清理负责。
        logger?.warn(
          { containerId: lifecycle.containerId, credentialId: labels.credentialId },
          "retained 容器绑定的凭证已停用或不存在，启动期不拉起该容器",
        );
        continue;
      }
      // 标签必须原样写回：persistentContainerMismatchReason 逐键比对标签，少写一
      // 个键会把每个带凭证标签的容器判为 mismatch，每次重启全量重建。
      credentialId = labels.credentialId;
      retainedCredential = credential;
    }
    try {
      await workspaceProvider?.configureLocalGitIdentity(lifecycle.workspacePath);
    } catch (error) {
      // A checkout can disappear between the marker check and spawning Git.
      if (!(await workspaceMissing())) throw error;
      warnMissingWorkspace();
      continue;
    }
    if (credentialId && retainedCredential) {
      // 启动期拉起一个挂着该凭证目录的容器，同样是一次「使用」，必须在审计里留痕，
      // 否则 P2-11 的聚合会看到一段没有任何使用记录、容器却在跑的窗口。
      // result 里刻意不写 source 层：本路径不做分层解析，凭证来自容器标签这一既成
      // 事实，填任何层都是编造。`origin` 让聚合侧能把它与四条解析路径区分开。
      await store.createAuditEvent({
        action: "credential_used",
        source: "system",
        projectId: lifecycle.projectId,
        mergeRequestIid: lifecycle.mergeRequestIid,
        credentialId: labels.credentialId,
        result: JSON.stringify({
          origin: "container_label",
          ownerUsername: retainedCredential.ownerUsername,
          agent: config.defaultAgent,
          method: retainedCredential.method,
        }),
      }).catch((error: unknown) => {
        logger?.warn({ err: error, containerId: lifecycle.containerId }, "写入 credential_used 审计失败");
      });
    }
    const runnerImage = runnerImageForAgent(config, config.defaultAgent);
    const containerName = lifecycle.containerId;
    await runner.ensurePersistentContainer({
      containerName,
      agent: config.defaultAgent,
      runnerImage,
      workspaceHostPath: lifecycle.workspacePath,
      workspaceContainerPath: workspaceContainerPathForMergeRequest(lifecycle.projectId, lifecycle.mergeRequestIid),
      labels: { ...buildRetainedContainerLabels({
        projectId: lifecycle.projectId,
        mergeRequestIid: lifecycle.mergeRequestIid,
        generation: lifecycle.generation,
        workspacePath: lifecycle.workspacePath,
        runnerImage,
        ...(credentialId ? { credentialId } : {}),
      }), ...(labels.codexGateway ? { [CODEX_GATEWAY_HISTORY_LABEL]: "true" } : {}) },
      dockerNetwork: config.runnerDockerNetwork,
      env: runnerEnvForMergeRequest(config, credentialLessInjection),
      // 镜像 tag 是提交 SHA，每次部署都会让全部 retained 容器「镜像过期」。启动期
      // 若逐个 rm+create，慢盘上单个 docker rm 就要几十秒到数分钟，而这里在 listen
      // 之前串行执行——部署期间 HTTP 长时间不可用。所以过期容器原样保留（不 start、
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
      // Artifact mounts are included so a container created before the blob
      // store was mounted — which would hand a resumed session a manifest whose
      // paths do not exist inside it — is recreated rather than reused.
      volumeMounts: [
        // retained 路径固定 retained: true：这里只有 config.defaultAgent，
        // 与容器真实 agent 不符时收窄凭证挂载会让容器被判 mismatch 并重建。
        ...runnerVolumeMounts(config, {
          agent: config.defaultAgent,
          retained: true,
          // 字段存在 = 已接线，hostDir 缺省 = 零条凭证挂载（见 RunnerVolumeMountOptions）。
          credentialInjection: {},
        }),
        ...artifactVolumeMounts(config),
      ],
      managedMountDestinations: managedMountDestinations(config),
      // 上一条注释的另一半：不收窄仍不够。enforce 下 worker 是按收窄期望建的容器
      // （只挂那一条凭证目录），启动对账拿三目录全挂去比对会判 mismatch 并重建，
      // 而重建用的正是对账自己的全挂期望——在途 MR 的容器每次重启都被换成挂着三份
      // 全局凭证材料的形态，凭证边界在运行时被这次重建绕开。对账无法判断这一轴，
      // 就整条排除掉，交给下一次任务（它有 task.agent 与本次解析结果）处置。
      ignoredMountDestinations: [
        ...credentialAxisDestinations(config),
        ...(labels.codexGateway ? [`${credentialContainerDir("codex", config)}/sessions`] : []),
      ],
    });
  }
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
): Promise<{ readable: boolean; threw?: boolean; credentialId?: string; codexGateway?: boolean }> {
  const inspect = runner.containerLaunch;
  if (typeof inspect !== "function") return { readable: false };
  try {
    const actual = await inspect.call(runner, containerName);
    const credentialId = credentialIdFromLabels(actual?.labels);
    return { readable: true, ...(credentialId ? { credentialId } : {}),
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

/** Requeue only recovered Docker reports with matching finalization evidence.
 * Ordinary report retries keep their existing schedule and claims. */
export async function reconcileRetainedDockerReportRetries(
  db: Pick<PrismaClient, "$queryRaw">,
  queue: Pick<TaskQueueAdapter, "enqueueReportRetry">,
): Promise<void> {
  const due = await db.$queryRaw<Array<{ id: string }>>`
    SELECT t.id FROM "Task" t LEFT JOIN "DockerRetainedReviewTranscript" r ON r."taskId" = t.id
    WHERE t."reportAttempts" < 3
      AND ((t.status = 'COMPLETED' AND r.generation = t."reportableGeneration" AND r."headSha" = t."reportableHeadSha")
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
    await queue.enqueue(task.id, { delayMs: processDelayMs(task.processAfter, now) });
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
