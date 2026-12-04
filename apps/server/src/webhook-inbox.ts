import { eventKind, headShaFromMergeRequestPayload } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload } from "@ci-agent/shared";

import type { TaskStore, WebhookInboxEntry, WebhookInboxStore } from "./store.ts";
import { isTransactionConflictError } from "./transaction-retry.ts";

/**
 * Webhook inbox (docs/operations/webhook-inbox.md).
 *
 * When a webhook's Serializable transactions keep aborting after the retry
 * policy ran out, answering 5xx loses the event: GitLab does not redeliver a
 * failed webhook (only "Resend request" by hand does), and a hook that keeps
 * failing gets auto-disabled for the whole project. So the event is parked in
 * the `WebhookInbox` table, GitLab gets 202 ("accepted, handled later"), and
 * this module replays it through the very same dispatcher the live route uses.
 *
 * A replay is idempotent because the dispatcher is: task creation dedupes on
 * `dedupeKey` and the latest-head reservation on the lifecycle row, and the
 * failed attempt committed nothing (its transaction aborted). Nothing is posted
 * on the merge request while the event is parked; whatever the replay creates
 * reports the usual way.
 */

export interface WebhookInboxConfig {
  /** Replays before the entry is given up as FAILED (an error log is the alert). */
  maxAttempts: number;
  pollIntervalMs: number;
  /** Delay before the first replay; doubles per failed replay up to `maxDelayMs`. */
  baseDelayMs: number;
  maxDelayMs: number;
}

/** 5 s, 10 s, 20 s … capped at 5 min: eight replays span roughly a quarter of an hour. */
export const DEFAULT_WEBHOOK_INBOX_CONFIG: WebhookInboxConfig = {
  maxAttempts: 8,
  pollIntervalMs: 5_000,
  baseDelayMs: 5_000,
  maxDelayMs: 300_000,
};

/** Settled rows are kept this long for inspection, then pruned. */
const SETTLED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const CLAIM_BATCH = 10;
// Persist the entry's verification state in existing inbox metadata. A raw
// historical delivery never has this kind unless its object_kind equals it.
const VERIFIED_NOTE_KIND = "verified:note";
/** A replay creates at most a few rows; a lease this long only matters when the process died mid-replay. */
const REPLAY_LEASE_MS = 5 * 60 * 1000;

export interface WebhookInboxLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface WebhookDispatchResult {
  statusCode: number;
  body: unknown;
}

/** The webhook route minus authentication and payload validation, which the parked event already passed. */
export type WebhookDispatch = (payload: GitLabWebhookPayload, webhookAuthenticated: boolean) => Promise<WebhookDispatchResult>;

export function webhookInboxSubject(payload: GitLabWebhookPayload): {
  eventKind: string;
  projectId?: number;
  mergeRequestIid?: number;
  issueIid?: number;
} {
  const record = payload as unknown as Record<string, unknown>;
  const eventKind = typeof record["object_kind"] === "string" ? record["object_kind"] : "unknown";
  const projectId = numberField(record["project"], "id");
  const attributes = record["object_attributes"];
  const noteable = attributes && typeof attributes === "object"
    ? (attributes as Record<string, unknown>)["noteable_type"]
    : undefined;
  const mergeRequestIid = numberField(record["merge_request"], "iid") ??
    (eventKind === "merge_request" ? numberField(attributes, "iid") : undefined);
  const issueIid = numberField(record["issue"], "iid") ??
    (eventKind === "issue" || (eventKind === "note" && noteable === "Issue") ? numberField(attributes, "iid") : undefined);
  return {
    eventKind,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(mergeRequestIid !== undefined ? { mergeRequestIid } : {}),
    ...(issueIid !== undefined ? { issueIid } : {}),
  };
}

/**
 * A parked `merge_request` event whose head is no longer the MR's head.
 *
 * Live deliveries arrive in push order, so the route trusts the payload's head.
 * A parked one does not: while push B sat in the inbox, push C may already have
 * reserved the MR's pending slot, and replaying B would supersede C and put the
 * older head back in line — the newest commit would never be reviewed. The
 * newer head's own delivery already covers the MR, so a stale event is dropped.
 * A failing lookup throws, which reschedules the replay instead of guessing.
 */
export async function staleMergeRequestHead(
  payload: GitLabWebhookPayload,
  currentHeadSha: (projectId: number, mergeRequestIid: number) => Promise<string | undefined>,
): Promise<{ headSha: string; currentHeadSha: string } | undefined> {
  const subject = webhookInboxSubject(payload);
  const headSha = headShaFromMergeRequestPayload(payload);
  if (subject.eventKind !== "merge_request" || subject.projectId === undefined || subject.mergeRequestIid === undefined || !headSha) {
    return undefined;
  }
  const current = await currentHeadSha(subject.projectId, subject.mergeRequestIid);
  return current && current !== headSha ? { headSha, currentHeadSha: current } : undefined;
}

export function webhookReplayDelayMs(
  replaysSoFar: number,
  config: Pick<WebhookInboxConfig, "baseDelayMs" | "maxDelayMs">,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(config.maxDelayMs, config.baseDelayMs * 2 ** replaysSoFar);
  // Equal jitter: never sooner than half the ceiling, so a replay does not land
  // back inside the burst that parked it, yet parked siblings spread out.
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}

/**
 * Parks a webhook whose dispatch failed with a transaction conflict. Returns
 * undefined (and logs) when even parking fails, so the caller can fall back to
 * the error it already had.
 */
export async function parkWebhook(input: {
  store: Pick<WebhookInboxStore, "enqueueWebhookInboxEntry">;
  payload: GitLabWebhookPayload;
  webhookAuthenticated: boolean;
  error: unknown;
  config: WebhookInboxConfig;
  logger: WebhookInboxLogger;
  now?: Date;
  random?: () => number;
}): Promise<WebhookInboxEntry | undefined> {
  const subject = webhookInboxSubject(input.payload);
  const now = input.now ?? new Date();
  const message = errorMessage(input.error);
  try {
    const entry = await input.store.enqueueWebhookInboxEntry({
      ...subject,
      ...(input.webhookAuthenticated && subject.eventKind !== VERIFIED_NOTE_KIND && eventKind(input.payload) === "note" ? { eventKind: VERIFIED_NOTE_KIND } : {}),
      payload: input.payload,
      lastError: message,
      nextAttemptAt: new Date(now.getTime() + webhookReplayDelayMs(0, input.config, input.random)).toISOString(),
    });
    input.logger.warn(
      { event: "webhook_deferred", inboxId: entry.id, ...subject, nextAttemptAt: entry.nextAttemptAt, error: message },
      "Webhook deferred to the inbox after transaction conflicts outlasted the retry policy",
    );
    return entry;
  } catch (parkError) {
    input.logger.error(
      { event: "webhook_defer_failed", ...subject, error: message, parkError: errorMessage(parkError) },
      "Webhook could not be deferred to the inbox; the event is lost unless GitLab's delivery is resent by hand",
    );
    return undefined;
  }
}

export class WebhookInboxReplayer {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private lastPrunedAt = 0;

  constructor(private readonly deps: {
    store: Pick<
      TaskStore,
      "claimDueWebhookInboxEntries" | "settleWebhookInboxEntry" | "pruneWebhookInboxEntries" | "createAuditEvent"
    >;
    dispatch: WebhookDispatch;
    config: WebhookInboxConfig;
    logger: WebhookInboxLogger;
    now?: () => Date;
    random?: () => number;
  }) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.deps.config.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.running;
  }

  /** One poll; overlapping calls share the poll in flight instead of claiming twice. */
  tick(): Promise<void> {
    if (!this.running) {
      this.running = this.drain().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async drain(): Promise<void> {
    const now = this.now();
    try {
      const entries = await this.deps.store.claimDueWebhookInboxEntries({
        now: now.toISOString(),
        claimUntil: new Date(now.getTime() + REPLAY_LEASE_MS).toISOString(),
        limit: CLAIM_BATCH,
      });
      // One at a time: the burst that parked these is exactly what must not be
      // recreated by replaying them all at once.
      for (const entry of entries) {
        await this.replay(entry);
      }
      await this.prune(now);
    } catch (error) {
      this.deps.logger.error({ event: "webhook_inbox_poll_failed", error: errorMessage(error) }, "Webhook inbox poll failed");
    }
  }

  private async replay(entry: WebhookInboxEntry): Promise<void> {
    const attempt = entry.attempts + 1;
    const payload = entry.payload as GitLabWebhookPayload | undefined;
    const webhookAuthenticated = entry.eventKind === VERIFIED_NOTE_KIND && payload !== undefined &&
      payload.object_kind !== VERIFIED_NOTE_KIND && eventKind(payload) === "note";
    const context = {
      inboxId: entry.id,
      eventKind: webhookAuthenticated ? "note" : entry.eventKind,
      projectId: entry.projectId,
      mergeRequestIid: entry.mergeRequestIid,
      issueIid: entry.issueIid,
      attempt,
      maxAttempts: this.deps.config.maxAttempts,
    };
    this.deps.logger.info({ event: "webhook_replay_started", ...context }, "Replaying deferred webhook");
    let result: WebhookDispatchResult;
    try {
      result = await this.deps.dispatch(entry.payload as GitLabWebhookPayload, webhookAuthenticated);
    } catch (error) {
      await this.fail(entry, attempt, context, error);
      return;
    }
    const completedAt = this.now().toISOString();
    await this.deps.store.settleWebhookInboxEntry({ id: entry.id, status: "SUCCEEDED", attempts: attempt, completedAt });
    const body = result.body && typeof result.body === "object" ? result.body as Record<string, unknown> : {};
    const outcome = typeof body["status"] === "string" ? body["status"] : undefined;
    const taskId = typeof body["taskId"] === "string" ? body["taskId"] : undefined;
    this.deps.logger.info(
      { event: "webhook_replay_succeeded", ...context, statusCode: result.statusCode, outcome, taskId },
      "Deferred webhook replayed",
    );
    // The audit row is what makes the replay visible on the task's timeline in
    // the console; an event without a project has no timeline to land on.
    if (entry.projectId === undefined) return;
    await this.deps.store.createAuditEvent({
      action: "webhook_replay",
      source: "gitlab",
      result: "succeeded",
      detail: `webhook 因数据库并发冲突暂存于 ${entry.createdAt}，第 ${attempt} 次补跑完成` +
        (outcome ? `：${outcome}` : ""),
      projectId: entry.projectId,
      ...(taskId ? { taskId } : {}),
      ...(entry.mergeRequestIid !== undefined ? { mergeRequestIid: entry.mergeRequestIid } : {}),
      ...(entry.issueIid !== undefined ? { issueIid: entry.issueIid } : {}),
    }).catch(() => undefined);
  }

  private async fail(
    entry: WebhookInboxEntry,
    attempt: number,
    context: Record<string, unknown>,
    error: unknown,
  ): Promise<void> {
    const message = errorMessage(error);
    const conflict = isTransactionConflictError(error);
    if (attempt >= this.deps.config.maxAttempts) {
      await this.deps.store.settleWebhookInboxEntry({
        id: entry.id,
        status: "FAILED",
        attempts: attempt,
        lastError: message,
        completedAt: this.now().toISOString(),
      });
      this.deps.logger.error(
        { event: "webhook_replay_exhausted", ...context, conflict, error: message },
        "Deferred webhook gave up after its last replay; the event is lost unless GitLab's delivery is resent by hand",
      );
      return;
    }
    const nextAttemptAt = new Date(
      this.now().getTime() + webhookReplayDelayMs(attempt, this.deps.config, this.deps.random),
    ).toISOString();
    await this.deps.store.settleWebhookInboxEntry({
      id: entry.id,
      status: "PENDING",
      attempts: attempt,
      lastError: message,
      nextAttemptAt,
    });
    this.deps.logger.warn(
      { event: "webhook_replay_failed", ...context, conflict, nextAttemptAt, error: message },
      "Deferred webhook replay failed; retrying later",
    );
  }

  private async prune(now: Date): Promise<void> {
    if (now.getTime() - this.lastPrunedAt < PRUNE_INTERVAL_MS) return;
    this.lastPrunedAt = now.getTime();
    const deleted = await this.deps.store.pruneWebhookInboxEntries(
      new Date(now.getTime() - SETTLED_RETENTION_MS).toISOString(),
    );
    if (deleted > 0) {
      this.deps.logger.info({ event: "webhook_inbox_pruned", deleted }, "Pruned settled webhook inbox entries");
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

function numberField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const text = message.replace(/\s+/g, " ").trim();
  return typeof code === "string" ? `${code}: ${text}` : text;
}
