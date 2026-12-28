/**
 * §18.8.19 按需语言服务: the definition peek's whole-file lookups (quick info
 * with its drill-down table, references) answered by a long-lived runner
 * container per (project, sha, language) — `ci-agent-hover-ts.mjs --serve`
 * or `ci-agent-goindex serve` — over NDJSON on stdin / stdout.
 *
 * - Sessions: at most `maxSessions` alive; past that an idle one (least
 *   recently used) is closed for a new one, else the lookup answers busy.
 *   Idle ones close after `idleMs`, any one at `maxLifetimeMs` once idle.
 * - Requests: one at a time per session (the language service is single
 *   threaded), at most `queue` waiting, each `requestTimeoutMs`.
 * - Answers are cached by (project, sha, file, line, col, kind); readers are
 *   rate limited (`rate` per `rateWindowMs`).
 * - A session's checkout is a `git archive` of the sha with the dependency
 *   cache linked in — cache hits only: a lookup never installs.
 *
 * The container, the export and the cache are injected (`LookupDeps`), so
 * tests run the extractor as a local process on a temp checkout.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ContainerMount, SessionExit, SessionProcess } from "../../ports/container-exec.ts";

export type LookupKind = "quickinfo" | "references" | "fileReferences";
export type LookupLanguage = "ts" | "go";

/** A file a lookup may ask about: in the checkout of the sha, or under the hover dependency cache. */
export type LookupFile = { kind: "repo"; path: string } | { kind: "cache"; cachePath: string };

export interface LookupTarget {
  projectId: number;
  mergeRequestIid: number;
  sourceTaskId?: string;
  sha: string;
  language: LookupLanguage;
  file: LookupFile;
  /** A repo path whose TS project a dependency file is asked in (the diff file the chain started from). */
  from?: string;
}


/** What a session process needs: argv, mounts, env, and the checkout the files map into. */
export interface SessionSpec {
  image?: string;
  /** The checkout inside the container (and on the host: mounts keep paths). */
  checkout: string;
  /** The dependency cache root (`<REVIEW_VIEW_HOVER_ROOT>/cache`), for `cache` files. */
  cacheRoot: string;
  command: string[];
  mounts: ContainerMount[];
  env?: Record<string, string>;
  /** Removed when the session closes. */
  scratch: string;
  /** Release mounted dependencies after process exit or a failed launch. */
  releaseCache?: () => void;
}

// 读者查询会话的配置形状与默认值已下沉到内核 review-view-config.ts（阶段一零散退出项第 1 项），config.ts 不再引用本模块；这里按原名再导出。
export { DEFAULT_LOOKUP_CONFIG, type LookupConfig } from "../../review-view-config.ts";
import type { LookupConfig } from "../../review-view-config.ts";

/**
 * Why a session ended (§18.8.19 退出原因):
 * - `closed`: this server closed it (idle, over age, evicted for a new one, shutdown);
 * - `killed`: killed from outside without an OOM (137 / 143: `docker kill`, a daemon restart, another
 *   deployment's leftover cleanup on the same docker host);
 * - `oom`: the kernel killed it for its `--memory` limit;
 * - `crashed`: any other exit (the language service died: exit code and stderr are logged).
 * `closed` and `killed` are recoverable: what was waiting is asked again in a new session.
 */
export type SessionExitCause = "closed" | "killed" | "oom" | "crashed";

export function classifySessionExit(exit: SessionExit | undefined, closing: boolean): SessionExitCause {
  if (closing) return "closed";
  if (exit?.oomKilled) return "oom";
  if (exit?.code === 137 || exit?.code === 143 || exit?.signal === "SIGKILL" || exit?.signal === "SIGTERM") return "killed";
  return "crashed";
}

/** The reader-facing reason of an unrecoverable exit. */
export function sessionExitReason(cause: "oom" | "crashed", exit: SessionExit | undefined, memoryMb: number): string {
  if (cause === "oom") return `语言服务超出内存上限（${memoryMb} MB）已退出，稍后再试`;
  const code = exit?.code ?? null;
  return code === null ? `语言服务异常退出${exit?.signal ? `（信号 ${exit.signal}）` : ""}，稍后再试` : `语言服务异常退出（退出码 ${code}），稍后再试`;
}

/** What the log line of an exit says. */
function describeExit(cause: SessionExitCause, exit: SessionExit | undefined): string {
  const parts = [{ closed: "本服务关闭", killed: "被外部终止", oom: "超出内存上限", crashed: "异常退出" }[cause]];
  parts.push(`退出码 ${exit?.code ?? "未知"}`);
  if (exit?.signal) parts.push(`信号 ${exit.signal}`);
  if (exit?.oomKilled !== undefined) parts.push(`OOMKilled=${exit.oomKilled}`);
  const stderr = exit?.stderr?.trim();
  return `${parts.join("，")}${stderr ? `；stderr 尾部：${stderr.slice(-STDERR_LOG_CHARS)}` : ""}`;
}

/** How much of a session's stderr (kept up to `STDERR_TAIL_CHARS`) is logged when it exits. */
const STDERR_LOG_CHARS = 1_000;

export interface LookupDeps {
  /** Prepares the checkout and the argv of a session; throws `LookupUnavailable` with a reader-facing reason. */
  prepare(target: Omit<LookupTarget, "file">, scratch: string): Promise<SessionSpec>;
  /** Starts the process (docker in production). */
  start(spec: SessionSpec & { name: string; memoryMb: number }): SessionProcess;
  /** Where scratch directories live (`<REVIEW_VIEW_HOVER_ROOT>/ondemand`). */
  scratchRoot: string;
  now?: () => number;
  log?: (message: string) => void;
}

/** A reason the reader sees (「当前工程缺少可用的依赖缓存，暂时无法按需查询」). */
export class LookupUnavailable extends Error {}

export type LookupResult =
  | { status: "ready"; answer: Record<string, unknown> }
  | { status: "none" }
  | { status: "pending"; retryAfterMs: number }
  | { status: "busy"; reason: string }
  | { status: "unavailable"; reason: string };

interface Pending {
  resolve: (answer: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** What a waiting request is answered when its session ended recoverably: ask again in a new one. */
const RESTART = "restart";

class Session {
  state: "starting" | "ready" | "failed" | "closed" = "starting";
  reason = "";
  readonly startedAt: number;
  lastUsed: number;
  spec?: SessionSpec;
  process?: SessionProcess;
  private nextId = 1;
  private readonly waiting = new Map<number, Pending>();
  /** Requests not yet answered (sent or queued), for the queue cap. */
  inFlight = 0;
  private chain: Promise<unknown> = Promise.resolve();
  /** Once the process has exited: what every request still queued behind the chain is answered. */
  private exitAnswer?: Record<string, unknown>;

  constructor(readonly key: string, now: number) {
    this.startedAt = now;
    this.lastUsed = now;
  }

  attach(process: SessionProcess, onReady: (ok: boolean, reason?: string) => void, onExit: (cause: SessionExitCause, exit?: SessionExit) => void, memoryMb: number): void {
    this.process = process;
    let ready = false;
    process.onLine((line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!ready && "ready" in message) {
        ready = true;
        onReady(message.ready === true, typeof message.error === "string" ? message.error : undefined);
        return;
      }
      const pending = typeof message.id === "number" ? this.waiting.get(message.id) : undefined;
      if (!pending) return;
      this.waiting.delete(message.id as number);
      clearTimeout(pending.timer);
      pending.resolve(message);
    });
    process.onExit((exit) => {
      const cause = classifySessionExit(exit, this.state === "closed");
      const recoverable = cause === "closed" || cause === "killed";
      const reason = recoverable ? "" : sessionExitReason(cause, exit, memoryMb);
      if (!ready) {
        ready = true;
        if (!recoverable) onReady(false, cause === "oom" ? reason : exit?.stderr?.trim().split("\n").at(-1) || (exit?.code != null ? `退出码 ${exit.code}` : undefined));
      }
      this.exitAnswer = recoverable ? { status: RESTART } : { status: "unavailable", reason };
      for (const [, pending] of this.waiting) {
        clearTimeout(pending.timer);
        pending.resolve(this.exitAnswer);
      }
      this.waiting.clear();
      if (this.state !== "closed") {
        if (recoverable) {
          // Not this session's fault: the next lookup starts a new one.
          this.state = "closed";
        } else if (this.state !== "failed" || !this.reason) {
          this.state = "failed";
          this.reason = reason;
        }
      }
      onExit(cause, exit);
    });
  }

  /** One request at a time: the next is written once the previous is answered (or timed out). */
  ask(request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    this.inFlight += 1;
    const run = this.chain.then(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          // Queued behind a request the session ended under (or closed by this server): never written to a dead process.
          const ended = this.exitAnswer ?? (this.state === "closed" ? { status: RESTART } : undefined);
          if (ended) {
            resolve(ended);
            return;
          }
          const id = this.nextId++;
          const timer = setTimeout(() => {
            this.waiting.delete(id);
            resolve({ status: "busy", reason: "按需查询超时，稍后再试" });
          }, timeoutMs);
          this.waiting.set(id, { resolve, timer });
          this.process?.write(`${JSON.stringify({ ...request, id })}\n`);
        }),
    );
    this.chain = run.catch(() => undefined);
    return run.finally(() => {
      this.inFlight -= 1;
    });
  }

  close(): void {
    this.state = "closed";
    this.process?.kill();
  }
}

/** The session key of a target. */
export function lookupSessionKey(target: Pick<LookupTarget, "projectId" | "sha" | "language" | "sourceTaskId">): string {
  return [target.projectId, target.sha, target.language, target.sourceTaskId].filter(value => value !== undefined).join(":");
}

export class LookupService {
  private readonly sessions = new Map<string, Session>();
  private readonly cache = new Map<string, LookupResult>();
  private readonly hits = new Map<string, number[]>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(
    readonly config: LookupConfig,
    private readonly deps: LookupDeps,
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Starts closing idle and over-age sessions every minute (not in tests that drive `sweep` themselves). */
  startSweeper(): void {
    this.sweeper ??= setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  /** Closes idle sessions past `idleMs`, and idle ones past `maxLifetimeMs`. */
  sweep(): void {
    const now = this.now();
    for (const session of [...this.sessions.values()]) {
      const idle = session.inFlight === 0;
      if (session.state === "failed" || (idle && (now - session.lastUsed > this.config.idleMs || now - session.startedAt > this.config.maxLifetimeMs))) {
        this.closeSession(session);
      }
    }
  }

  private closeSession(session: Session): void {
    session.close();
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    const scratch = session.spec?.scratch;
    if (scratch) void rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    this.deps.log?.(`按需查询：关闭会话 ${session.key}`);
  }

  close(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    for (const session of [...this.sessions.values()]) this.closeSession(session);
  }

  get liveSessions(): number {
    return this.sessions.size;
  }

  /** Per-reader rate limit: true when this reader may ask now. */
  allow(reader: string): boolean {
    const now = this.now();
    const recent = (this.hits.get(reader) ?? []).filter((at) => now - at < this.config.rateWindowMs);
    if (recent.length >= this.config.rate) {
      this.hits.set(reader, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(reader, recent);
    return true;
  }

  /**
   * Starts (or reuses) the target's session without asking anything: the
   * peek opening a whole file warms its session before the first hover.
   */
  warm(target: Omit<LookupTarget, "file">): void {
    void this.session(target);
  }

  private session(target: Omit<LookupTarget, "file">): Session | "busy" {
    const key = lookupSessionKey(target);
    const existing = this.sessions.get(key);
    // A failed session is reported once by `lookup` (which then closes it); the next lookup starts anew.
    if (existing && existing.state !== "closed") return existing;
    if (existing) this.sessions.delete(key);
    if (this.sessions.size >= this.config.maxSessions) {
      const idle = [...this.sessions.values()].filter((session) => session.inFlight === 0 && session.state !== "starting").sort((x, y) => x.lastUsed - y.lastUsed)[0];
      if (!idle) return "busy";
      this.closeSession(idle);
    }
    const session = new Session(key, this.now());
    this.sessions.set(key, session);
    const scratch = path.join(this.deps.scratchRoot, `${createHash("sha1").update(key).digest("hex").slice(0, 12)}-${randomUUID().slice(0, 8)}`);
    void (async () => {
      try {
        await mkdir(scratch, { recursive: true });
        const spec = await this.deps.prepare(target, scratch);
        if (session.state === "closed") {
          spec.releaseCache?.();
          await rm(scratch, { recursive: true, force: true });
          return;
        }
        session.spec = spec;
        const process = this.deps.start({ ...spec, name: `ci-agent-lookup-${randomUUID().slice(0, 12)}`, memoryMb: this.config.memoryMb });
        session.attach(process, (ok, reason) => {
          if (ok) {
            session.state = "ready";
            this.deps.log?.(`按需查询：会话 ${key} 就绪（${Math.round((this.now() - session.startedAt) / 1000)} 秒）`);
          } else {
            session.state = "failed";
            session.reason = reason ? `语言服务启动失败：${reason.slice(0, 200)}` : "语言服务启动失败";
          }
        }, (cause, exit) => {
          spec.releaseCache?.();
          this.deps.log?.(`按需查询：会话 ${key} 进程退出（${describeExit(cause, exit)}）`);
          // Killed from outside: gone from the map now (its scratch too), so the next lookup starts anew.
          if (cause === "killed" && this.sessions.get(key) === session) this.closeSession(session);
        }, this.config.memoryMb);
      } catch (error) {
        session.spec?.releaseCache?.();
        session.state = "failed";
        session.reason = error instanceof LookupUnavailable ? error.message : `语言服务启动失败：${String((error as Error)?.message ?? error).slice(0, 200)}`;
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
    return session;
  }

  /** The container path of a lookup file, under the session's checkout or the cache root. */
  private fileOf(spec: SessionSpec, file: LookupFile): string {
    return file.kind === "repo" ? path.join(spec.checkout, file.path) : path.join(spec.cacheRoot, file.cachePath);
  }

  /**
   * `retried`: this is the one transparent retry of a request whose session ended under it for a
   * recoverable cause (closed by this server, or killed from outside) — §18.8.19 退出原因.
   */
  async lookup(target: LookupTarget, kind: LookupKind, line: number, col: number, extra: Record<string, unknown> = {}, retried = false): Promise<LookupResult> {
    if (!this.config.enabled) return { status: "unavailable", reason: "部署关闭了按需查询" };
    const cacheKey = [lookupSessionKey(target), target.file.kind, target.file.kind === "repo" ? target.file.path : target.file.cachePath, line, col, kind].join("|");
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return cached;
    }
    const session = this.session(target);
    if (session === "busy") return { status: "busy", reason: "按需查询繁忙，稍后再试" };
    session.lastUsed = this.now();
    if (session.state === "starting") return { status: "pending", retryAfterMs: 2_000 };
    if (session.state === "failed" || !session.spec) {
      const reason = session.reason || "语言服务不可用";
      // Failed sessions are retried on a later lookup, not on this one.
      this.closeSession(session);
      return { status: "unavailable", reason };
    }
    if (session.inFlight >= this.config.queue) return { status: "busy", reason: "按需查询繁忙，稍后再试" };
    const answer = await session.ask(
      { kind, file: this.fileOf(session.spec, target.file), line, col, ...(target.from ? { from: target.from } : {}), ...extra },
      this.config.requestTimeoutMs,
    );
    session.lastUsed = this.now();
    if (answer.status === RESTART) {
      // The session ended under the request, not for its sake: ask again in a new one (which answers
      // pending while it starts, and the card asks again); a second time, just pending.
      if (this.sessions.get(session.key) === session) this.closeSession(session);
      return retried ? { status: "pending", retryAfterMs: 2_000 } : this.lookup(target, kind, line, col, extra, true);
    }
    const result: LookupResult = answer.status === "ready" || answer.status === "skipped"
      ? { status: "ready", answer }
      : answer.status === "none"
        ? { status: "none" }
        : answer.status === "busy"
          ? { status: "busy", reason: String(answer.reason ?? "按需查询繁忙，稍后再试") }
          : { status: "unavailable", reason: String(answer.reason ?? "语言服务不可用") };
    if (result.status === "ready" || result.status === "none") {
      this.cache.set(cacheKey, result);
      while (this.cache.size > 5_000) this.cache.delete(this.cache.keys().next().value!);
    }
    return result;
  }
}

/**
 * The deployment a lookup container belongs to, from its scratch root (a host path, distinct per
 * deployment): several deployments may share one docker host (the test machine runs the e2e stack beside
 * the real one), and each cleans up only its own containers at start.
 */
export function lookupOwner(scratchRoot: string): string {
  return createHash("sha1").update(path.resolve(scratchRoot)).digest("hex").slice(0, 16);
}

/**
 * At server start: sessions do not survive a restart. Removes the scratch checkouts left behind and
 * the containers this deployment (`owner`) left — never another deployment's on the same docker host.
 */
export async function cleanupLookupLeftovers(scratchRoot: string, sweepSessions: (owner: string) => Promise<void>): Promise<void> {
  await rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
  // Through the container execution port (M7c): this deployment's session containers only.
  await sweepSessions(lookupOwner(scratchRoot));
}

/** Writes a session's init file and returns its path. */
export async function writeSessionInit(scratch: string, init: Record<string, unknown>): Promise<string> {
  const file = path.join(scratch, "init.json");
  await writeFile(file, JSON.stringify(init));
  return file;
}
