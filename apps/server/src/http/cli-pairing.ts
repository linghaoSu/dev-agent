import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import IORedis from "ioredis";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { AppConfig } from "../config.ts";
import type { TaskStore } from "../store.ts";
import { betweenWorkerClaims, type CliControlDependencies } from "./cli-control.ts";
import { hasReadScope, hasWriteScope, type AuthenticatedGitLabUser, type GitLabUserAuth } from "./gitlab-user-auth.ts";

export const CLI_WATCH_SCOPE = "task:watch" as const;
export const CLI_CONTROL_SCOPE = "task:control" as const;
export type CliScope = typeof CLI_WATCH_SCOPE | typeof CLI_CONTROL_SCOPE;
const PAIRING_TTL_MS = 5 * 60_000;
const GRANT_TTL_MS = 15 * 60_000;
const INTERVAL_SECONDS = 1;
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PAIRING_ID = /^[a-f0-9]{32}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
/** Pairing creation is anonymous (the CLI has no identity yet), so it is only
 * counted for an existing task: each task gets its own bucket, and the
 * deployment-wide ceiling only fills from many distinct real tasks. Requests
 * for unknown task ids neither consume quota nor store anything. */
export const CLI_PAIRING_CREATE_PER_TASK_LIMIT = 10;
export const CLI_PAIRING_CREATE_GLOBAL_LIMIT = 600;
const RATE_WINDOW_MS = 60_000;

export class CliPairingError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

/** Only opaque hashes and public identity metadata are stored. No OAuth token. */
export interface CliPairingStorage {
  readonly mode: "redis" | "single-process";
  /** Counts one creation for an existing task; false once its bucket or the global ceiling is full. */
  allowCreate(taskId: string): Promise<boolean>;
  createPairing(id: string, value: string, ttlMs: number): Promise<boolean>;
  getPairing(id: string): Promise<string | undefined>;
  comparePairing(id: string, expected: string, next: string, ttlMs: number): Promise<boolean>;
  consumePairing(id: string, expected: string, grantHash: string, grant: string, ttlMs: number): Promise<boolean>;
  getGrant(hash: string): Promise<string | undefined>;
  deleteGrant(hash: string): Promise<void>;
  close(): Promise<void>;
}

/** Explicit single-process fallback. A restart revokes all outstanding grants. */
export class MemoryCliPairingStorage implements CliPairingStorage {
  readonly mode = "single-process" as const;
  private readonly records = new Map<string, { value: string; expiresAt: number }>();
  private rate = { start: 0, global: 0, perTask: new Map<string, number>() };
  constructor(private readonly now: () => number = Date.now) {}
  async allowCreate(taskId: string): Promise<boolean> {
    if (this.now() - this.rate.start >= RATE_WINDOW_MS) this.rate = { start: this.now(), global: 0, perTask: new Map() };
    const forTask = (this.rate.perTask.get(taskId) ?? 0) + 1;
    this.rate.perTask.set(taskId, forTask);
    // A task over its own bucket does not also drain the shared ceiling.
    if (forTask > CLI_PAIRING_CREATE_PER_TASK_LIMIT) return false;
    return ++this.rate.global <= CLI_PAIRING_CREATE_GLOBAL_LIMIT;
  }
  private get(key: string): string | undefined {
    const row = this.records.get(key);
    if (row && row.expiresAt > this.now()) return row.value;
    this.records.delete(key);
    return undefined;
  }
  private set(key: string, value: string, ttlMs: number): void {
    for (const entry of this.records.keys()) this.get(entry);
    if (this.records.size >= 4_096 && !this.records.has(key)) throw new CliPairingError(429, "CLI pairing capacity reached");
    this.records.set(key, { value, expiresAt: this.now() + ttlMs });
  }
  async createPairing(id: string, value: string, ttlMs: number): Promise<boolean> {
    if (this.get(`p:${id}`)) return false;
    this.set(`p:${id}`, value, ttlMs); return true;
  }
  async getPairing(id: string): Promise<string | undefined> { return this.get(`p:${id}`); }
  async comparePairing(id: string, expected: string, next: string, ttlMs: number): Promise<boolean> {
    if (this.get(`p:${id}`) !== expected) return false;
    this.set(`p:${id}`, next, ttlMs); return true;
  }
  async consumePairing(id: string, expected: string, grantHash: string, grant: string, ttlMs: number): Promise<boolean> {
    if (this.get(`p:${id}`) !== expected || this.get(`g:${grantHash}`)) return false;
    this.set(`g:${grantHash}`, grant, ttlMs); this.records.delete(`p:${id}`); return true;
  }
  async getGrant(hash: string): Promise<string | undefined> { return this.get(`g:${hash}`); }
  async deleteGrant(hash: string): Promise<void> { this.records.delete(`g:${hash}`); }
  async close(): Promise<void> { this.records.clear(); }
}

const RATE_SCRIPT = `local t=redis.call('INCR',KEYS[2]); if t==1 then redis.call('PEXPIRE',KEYS[2],ARGV[1]) end; if t>tonumber(ARGV[2]) then return 0 end; local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n<=tonumber(ARGV[3]) and 1 or 0`;
const COMPARE_SCRIPT = `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]); return 1`;
const CONSUME_SCRIPT = `if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('EXISTS',KEYS[2])==1 then return 0 end; redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3]); redis.call('DEL',KEYS[1]); return 1`;

/** Redis Lua keeps approval CAS and single poll consumption atomic across replicas. */
export class RedisCliPairingStorage implements CliPairingStorage {
  readonly mode = "redis" as const;
  constructor(private readonly redis: IORedis, private readonly prefix = "ci-agent:cli-watch:{auth}:v1", private readonly ownsClient = false) {}
  private key(kind: string, id = ""): string { return `${this.prefix}:${kind}:${id}`; }
  async allowCreate(taskId: string): Promise<boolean> {
    return Number(await this.redis.eval(RATE_SCRIPT, 2, this.key("rate"), this.key("rate-task", taskId),
      RATE_WINDOW_MS, CLI_PAIRING_CREATE_PER_TASK_LIMIT, CLI_PAIRING_CREATE_GLOBAL_LIMIT)) === 1;
  }
  async createPairing(id: string, value: string, ttlMs: number): Promise<boolean> {
    return await this.redis.set(this.key("pairing", id), value, "PX", ttlMs, "NX") === "OK";
  }
  async getPairing(id: string): Promise<string | undefined> { return (await this.redis.get(this.key("pairing", id))) ?? undefined; }
  async comparePairing(id: string, expected: string, next: string, ttlMs: number): Promise<boolean> {
    return Number(await this.redis.eval(COMPARE_SCRIPT, 1, this.key("pairing", id), expected, next, ttlMs)) === 1;
  }
  async consumePairing(id: string, expected: string, grantHash: string, grant: string, ttlMs: number): Promise<boolean> {
    return Number(await this.redis.eval(CONSUME_SCRIPT, 2, this.key("pairing", id), this.key("grant", grantHash), expected, grant, ttlMs)) === 1;
  }
  async getGrant(hash: string): Promise<string | undefined> { return (await this.redis.get(this.key("grant", hash))) ?? undefined; }
  async deleteGrant(hash: string): Promise<void> { await this.redis.del(this.key("grant", hash)); }
  async close(): Promise<void> { if (this.ownsClient) this.redis.disconnect(); }
}

export function createCliPairingStorage(redisUrl?: string, prefix?: string): CliPairingStorage {
  if (!redisUrl) return new MemoryCliPairingStorage();
  const redis = new IORedis(redisUrl, {
    lazyConnect: true, connectTimeout: 5_000, maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(250 * attempt, 5_000),
    autoResendUnfulfilledCommands: false,
  });
  // Command failures are returned as a safe 503; never log a Redis connection URL.
  redis.on("error", () => {});
  return new RedisCliPairingStorage(redis, prefix, true);
}

interface Pairing {
  state: "pending" | "approved";
  taskId: string;
  scope: CliScope;
  pollHash: string;
  userCode: string;
  expiresAt: number;
  approvalHash?: string;
  approvalUserId?: number;
  userId?: number;
}
interface Grant { taskId: string; scope: CliScope; userId: number; expiresAt: number }
export interface CliPairingApproval {
  pairingId: string; taskId: string; project: string; username: string; userCode: string; csrfToken: string; expiresAt: string;
  scope?: CliScope;
}
type Auth = Pick<GitLabUserAuth, "enabled" | "authenticateUserId" | "projectAccessLevel">;
type ApprovedCliGrant<S extends CliScope> = { status: "approved"; taskId: string; expiresAt: string } &
  (S extends typeof CLI_CONTROL_SCOPE ? { scope: typeof CLI_CONTROL_SCOPE; controlGrant: string } : { scope: typeof CLI_WATCH_SCOPE; watchGrant: string });

export class CliPairingService<S extends CliScope = typeof CLI_WATCH_SCOPE> {
  private readonly now: () => number;
  private readonly baseUrl: URL;
  constructor(private readonly options: {
    publicBaseUrl: string; auth: Auth; getTask: (taskId: string) => Promise<Task | undefined>;
    storage: CliPairingStorage; now?: () => number;
    /** Control uses a separate service/storage prefix and an explicit approval.
     * The default service continues to accept only task:watch grants. */
    scope?: S;
    authorizeControlledTask?: (task: Task, user: AuthenticatedGitLabUser, purpose: "approve" | "read", operationId?: string) => Promise<boolean>;
  }) {
    this.now = options.now ?? Date.now;
    this.baseUrl = new URL(options.publicBaseUrl);
    if (!["http:", "https:"].includes(this.baseUrl.protocol) || this.baseUrl.username || this.baseUrl.password || this.baseUrl.search || this.baseUrl.hash) {
      throw new Error("CLI pairing requires a public HTTP(S) server URL");
    }
  }
  private assertEnabled(): void {
    if (!this.options.auth.enabled) throw new CliPairingError(503, `${this.label} requires GitLab OAuth`);
  }
  private get scope(): CliScope { return this.options.scope ?? CLI_WATCH_SCOPE; }
  /** Errors name the scope that failed, so a control failure is not reported as watch. */
  private get label(): string { return scopeLabel(this.scope); }
  private async storage<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) { if (error instanceof CliPairingError) throw error; throw new CliPairingError(503, `${this.label} authorization unavailable`); }
  }
  private async pairing(id: string): Promise<{ row: Pairing; raw: string }> {
    this.assertEnabled();
    if (!PAIRING_ID.test(id)) throw new CliPairingError(404, "CLI pairing not found");
    const raw = await this.storage(() => this.options.storage.getPairing(id));
    if (!raw) throw new CliPairingError(410, "CLI pairing expired or already consumed");
    const row = parsePairing(raw, this.scope);
    if (row.expiresAt <= this.now()) throw new CliPairingError(410, "CLI pairing expired or already consumed");
    return { row, raw };
  }
  private async authorizedTask(user: AuthenticatedGitLabUser | undefined, taskId: string, allowTerminalRead = false, operationId?: string): Promise<{ task: Task; accessLevel: number }> {
    if (!user || !hasReadScope(user)) throw new CliPairingError(401, "GitLab read authorization required");
    if (this.scope === CLI_CONTROL_SCOPE && !hasWriteScope(user)) throw new CliPairingError(403, "GitLab write authorization required");
    const task = await this.options.getTask(taskId);
    if (!task || task.privateReviewQuestion) throw new CliPairingError(404, "Task not found");
    const accessLevel = await this.options.auth.projectAccessLevel(user, task.project.id);
    if (accessLevel === "unavailable") throw new CliPairingError(503, `${this.label} authorization unavailable`);
    if (accessLevel < (this.scope === CLI_CONTROL_SCOPE ? 30 : 20)) throw new CliPairingError(404, "Task not found");
    if (this.scope === CLI_CONTROL_SCOPE) {
      const actor = task.approvalActor ?? task.triggerActor;
      if ((!allowTerminalRead && task.status !== "RUNNING") || actor?.gitlabUserId !== user.id || !this.options.authorizeControlledTask) throw new CliPairingError(404, "Controlled task not available");
      if (!(await this.options.authorizeControlledTask(task, user, allowTerminalRead ? "read" : "approve", allowTerminalRead ? operationId : undefined))) {
        // A running task's coordinator can briefly lack its live claim (recovery
        // between Worker steps). A grant read then retries and keeps the grant;
        // only a task that is no longer running ends it.
        if (allowTerminalRead && betweenWorkerClaims(task)) throw new CliPairingError(503, "Controlled task temporarily unavailable");
        throw new CliPairingError(404, "Controlled task not available");
      }
    }
    return { task, accessLevel };
  }
  private async taskFor(user: AuthenticatedGitLabUser | undefined, taskId: string): Promise<Task> { return (await this.authorizedTask(user, taskId)).task; }
  private async freshUser(userId: number): Promise<AuthenticatedGitLabUser | undefined> {
    const user = await this.options.auth.authenticateUserId(userId);
    return user?.id === userId ? user : undefined;
  }
  async create(taskId: string): Promise<{
    pairingId: string; pollSecret: string; verificationUri: string; userCode: string; expiresAt: string; intervalSeconds: number;
  }> {
    this.assertEnabled();
    if (typeof taskId !== "string" || !TASK_ID.test(taskId)) throw new CliPairingError(400, "Invalid task id");
    // Unknown task ids are rejected before any quota or storage is touched, so
    // anonymous requests with made-up ids cannot exhaust everyone's quota.
    // Task ids are random UUIDs: confirming that a known id exists reveals
    // nothing beyond what the id holder already has.
    const task = await this.storage(() => this.options.getTask(taskId));
    if (!task || task.privateReviewQuestion || task.id !== taskId) throw new CliPairingError(404, "Task not found");
    if (!(await this.storage(() => this.options.storage.allowCreate(taskId)))) throw new CliPairingError(429, "CLI pairing rate limit reached");
    const pairingId = randomBytes(16).toString("hex");
    const pollSecret = secret();
    const row: Pairing = { state: "pending", taskId, scope: this.scope, pollHash: hash(pollSecret), userCode: randomBytes(4).toString("hex").toUpperCase(), expiresAt: this.now() + PAIRING_TTL_MS };
    if (!(await this.storage(() => this.options.storage.createPairing(pairingId, JSON.stringify(row), PAIRING_TTL_MS)))) throw new CliPairingError(503, "CLI pairing unavailable");
    const verificationUri = new URL(`/api/cli/${this.scope === CLI_CONTROL_SCOPE ? "control-pairings" : "pairings"}/${pairingId}`, this.baseUrl).toString();
    return { pairingId, pollSecret, verificationUri, userCode: row.userCode, expiresAt: new Date(row.expiresAt).toISOString(), intervalSeconds: INTERVAL_SECONDS };
  }
  async beginApproval(pairingId: string, user: AuthenticatedGitLabUser): Promise<CliPairingApproval> {
    const { row, raw } = await this.pairing(pairingId);
    if (row.state !== "pending") throw new CliPairingError(409, "CLI pairing already approved");
    const task = await this.taskFor(user, row.taskId);
    const csrfToken = secret();
    const next: Pairing = { ...row, approvalHash: hash(csrfToken), approvalUserId: user.id };
    if (!(await this.storage(() => this.options.storage.comparePairing(pairingId, raw, JSON.stringify(next), Math.max(1, row.expiresAt - this.now()))))) throw new CliPairingError(409, "CLI pairing changed; reload authorization page");
    return { pairingId, taskId: task.id, project: task.project.pathWithNamespace, username: user.username, userCode: row.userCode, csrfToken, expiresAt: new Date(row.expiresAt).toISOString(),
      ...(this.scope === CLI_CONTROL_SCOPE ? { scope: CLI_CONTROL_SCOPE } : {}) };
  }
  async approve(pairingId: string, csrfToken: string, user: AuthenticatedGitLabUser, origin: string | undefined): Promise<{ approved: true; scope: CliScope }> {
    if (origin !== this.baseUrl.origin) throw new CliPairingError(403, "CLI pairing origin rejected");
    const { row, raw } = await this.pairing(pairingId);
    if (row.state !== "pending" || row.approvalUserId !== user.id || !TOKEN.test(csrfToken) || !row.approvalHash || !hashEquals(row.approvalHash, hash(csrfToken))) throw new CliPairingError(403, "CLI pairing authorization rejected");
    await this.taskFor(user, row.taskId);
    const next: Pairing = { state: "approved", taskId: row.taskId, scope: this.scope, pollHash: row.pollHash, userCode: row.userCode, userId: user.id, expiresAt: row.expiresAt };
    if (!(await this.storage(() => this.options.storage.comparePairing(pairingId, raw, JSON.stringify(next), Math.max(1, row.expiresAt - this.now()))))) throw new CliPairingError(409, "CLI pairing changed; restart authorization");
    return { approved: true, scope: this.scope };
  }
  async poll(pairingId: string, authorization: string | undefined): Promise<
    { status: "pending"; intervalSeconds: number } |
    ApprovedCliGrant<S>
  >;
  async poll(pairingId: string, authorization: string | undefined): Promise<
    { status: "pending"; intervalSeconds: number } | ApprovedCliGrant<CliScope>
  > {
    const { row, raw } = await this.pairing(pairingId);
    const pollSecret = bearer(authorization);
    if (!hashEquals(row.pollHash, hash(pollSecret))) throw new CliPairingError(401, "CLI pairing secret rejected");
    if (row.state === "pending") return { status: "pending", intervalSeconds: INTERVAL_SECONDS };
    const user = await this.freshUser(row.userId!);
    await this.taskFor(user, row.taskId);
    const opaqueGrant = secret();
    const grant: Grant = { taskId: row.taskId, scope: this.scope, userId: row.userId!, expiresAt: this.now() + GRANT_TTL_MS };
    if (!(await this.storage(() => this.options.storage.consumePairing(pairingId, raw, hash(opaqueGrant), JSON.stringify(grant), GRANT_TTL_MS)))) throw new CliPairingError(410, "CLI pairing expired or already consumed");
    return { status: "approved", ...(this.scope === CLI_CONTROL_SCOPE ? { scope: CLI_CONTROL_SCOPE, controlGrant: opaqueGrant } : { scope: CLI_WATCH_SCOPE, watchGrant: opaqueGrant }),
      taskId: row.taskId, expiresAt: new Date(grant.expiresAt).toISOString() };
  }
  /** Revalidate OAuth identity and Reporter access on every polled watch request. */
  async authenticateWatch(taskId: string, authorization: string | undefined): Promise<Task> {
    if (this.scope !== CLI_WATCH_SCOPE) throw new CliPairingError(401, "CLI watch authorization required");
    return (await this.authenticateGrant(taskId, authorization)).task;
  }
  /** operationId lets the exact-operation read route confirm a persisted rejection after the runtime ended. */
  async authenticateControl(taskId: string, authorization: string | undefined, operationId?: string): Promise<{ scope: typeof CLI_CONTROL_SCOPE; taskId: string; userId: number; accessLevel: number }> {
    if (this.scope !== CLI_CONTROL_SCOPE) throw new CliPairingError(401, "CLI control authorization required");
    const { task, userId, accessLevel } = await this.authenticateGrant(taskId, authorization, true, operationId);
    return { scope: CLI_CONTROL_SCOPE, taskId: task.id, userId, accessLevel };
  }
  private async authenticateGrant(taskId: string, authorization: string | undefined, allowTerminalRead = false, operationId?: string): Promise<{ task: Task; userId: number; accessLevel: number }> {
    this.assertEnabled();
    const grantHash = hash(bearer(authorization));
    const raw = await this.storage(() => this.options.storage.getGrant(grantHash));
    if (!raw) throw new CliPairingError(401, `${this.label} grant expired or invalid`);
    const grant = parseGrant(raw, this.scope);
    if (grant.expiresAt <= this.now() || grant.taskId !== taskId) throw new CliPairingError(401, `${this.label} grant expired or invalid`);
    try {
      return { ...await this.authorizedTask(await this.freshUser(grant.userId), taskId, allowTerminalRead, operationId), userId: grant.userId };
    } catch (error) {
      if (error instanceof CliPairingError && [401, 404].includes(error.statusCode)) await this.storage(() => this.options.storage.deleteGrant(grantHash));
      throw error;
    }
  }
}

function scopeLabel(scope: CliScope): string { return scope === CLI_CONTROL_SCOPE ? "CLI control" : "CLI watch"; }
function secret(): string { return randomBytes(32).toString("base64url"); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function hashEquals(a: string, b: string): boolean { return HASH.test(a) && HASH.test(b) && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex")); }
function bearer(value: string | undefined): string {
  const token = value?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) throw new CliPairingError(401, "CLI authorization required");
  return token;
}
function parsePairing(raw: string, expectedScope: CliScope): Pairing {
  try {
    const row = JSON.parse(raw) as Pairing;
    if (!row || !["pending", "approved"].includes(row.state) || typeof row.taskId !== "string" || !TASK_ID.test(row.taskId) || row.scope !== expectedScope || typeof row.pollHash !== "string" || !HASH.test(row.pollHash) || typeof row.userCode !== "string" || !/^[A-F0-9]{8}$/.test(row.userCode) || !Number.isSafeInteger(row.expiresAt) || (row.state === "approved" && (!Number.isSafeInteger(row.userId) || row.userId! <= 0))) throw new Error();
    return row;
  } catch { throw new CliPairingError(503, `${scopeLabel(expectedScope)} authorization unavailable`); }
}
function parseGrant(raw: string, expectedScope: CliScope): Grant {
  try {
    const row = JSON.parse(raw) as Grant;
    if (!row || typeof row.taskId !== "string" || !TASK_ID.test(row.taskId) || row.scope !== expectedScope || !Number.isSafeInteger(row.userId) || row.userId <= 0 || !Number.isSafeInteger(row.expiresAt)) throw new Error();
    return row;
  } catch { throw new CliPairingError(503, `${scopeLabel(expectedScope)} authorization unavailable`); }
}

function html(value: string): string { return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!); }

/** Server-rendered approval page; root wires OAuth, no React or provider token. */
export function renderCliPairingApprovalPage(approval: CliPairingApproval, nonce: string): string {
  const control = approval.scope === CLI_CONTROL_SCOPE;
  const label = control ? "接管" : "观看";
  const explanation = control ? "授权此命令在输入后接管当前任务。没有输入时任务继续执行；使用 /return 明确归还给自动流程。" : "授权此命令查看任务的实时日志。任务持续执行，退出观看不会停止任务。";
  const data = JSON.stringify({ pairingId: approval.pairingId, csrfToken: approval.csrfToken,
    basePath: control ? "/api/cli/control-pairings/" : "/api/cli/pairings/" }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CI Agent 命令行${label}授权</title></head><body>
<main><h1>授权命令行${label}</h1><p>当前 GitLab 用户：${html(approval.username)}</p><p>项目：${html(approval.project)}</p><p>任务：${html(approval.taskId)}</p><p>核对命令行显示的配对码：<strong>${html(approval.userCode)}</strong></p><p>${explanation}</p><button id="approve" type="button">${control ? "允许接管当前任务" : "允许只读观看"}</button><p id="result" role="status"></p></main>
<script nonce="${html(nonce)}">const pairing=${data};document.getElementById('approve').addEventListener('click',async()=>{const b=document.getElementById('approve');b.disabled=true;try{const r=await fetch(pairing.basePath+pairing.pairingId+'/approve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({csrfToken:pairing.csrfToken})});document.getElementById('result').textContent=r.ok?'已授权，可以返回命令行。':'授权未完成，请在命令行重新连接。';}catch{document.getElementById('result').textContent='授权响应未确认，请在命令行重新连接。';}});</script></body></html>`;
}

export interface CliPairingDeps {
  config: Pick<AppConfig, "redisUrl" | "publicBaseUrl">;
  store: Pick<TaskStore, "getTask">;
  userAuth: GitLabUserAuth;
  cliControl: Pick<CliControlDependencies, "store" | "available"> | undefined;
}

/**
 * CLI 查看 / 控制配对的装配（consolidation-plan-2026-11「阶段一零散退出项」S4）：两个配对存储、两个配对服务，
 * 以及路由用的 cliAction / requireCliPairing / requireCliControlPairing。原在 app.ts 的 createServerApp 里，逐字搬来。
 * 会注册两个 onClose 钩子（关闭配对存储），所以调用点仍在 app.ts 原位置：cors 之前、能力模块的钩子之前。
 */
export function createCliPairing(fastify: FastifyInstance, { config, store, userAuth, cliControl }: CliPairingDeps) {
  const cliPairingStorage = userAuth.enabled ? createCliPairingStorage(config.redisUrl) : undefined;
  const cliPairing = cliPairingStorage ? new CliPairingService({
    publicBaseUrl: config.publicBaseUrl,
    auth: userAuth,
    getTask: (taskId) => store.getTask(taskId),
    storage: cliPairingStorage,
  }) : undefined;
  if (cliPairingStorage) fastify.addHook("onClose", async () => cliPairingStorage.close());
  const cliControlPairingStorage = userAuth.enabled && cliControl
    ? createCliPairingStorage(config.redisUrl, "ci-agent:cli-control:v1") : undefined;
  const cliControlPairing = cliControlPairingStorage && cliControl ? new CliPairingService({
    publicBaseUrl: config.publicBaseUrl, auth: userAuth, getTask: taskId => store.getTask(taskId),
    storage: cliControlPairingStorage, scope: CLI_CONTROL_SCOPE,
    authorizeControlledTask: async (task, _user, purpose, operationId) => {
      const state = await cliControl.store.get(task.id);
      return Boolean(state?.native && task.agent === "codex" && await cliControl.available(task, state, purpose, operationId));
    },
  }) : undefined;
  if (cliControlPairingStorage) fastify.addHook("onClose", async () => cliControlPairingStorage.close());
  const cliAction = async (reply: FastifyReply, action: () => Promise<unknown>, unavailable = "CLI watch authorization unavailable") => {
    try { return await action(); }
    catch (error) {
      return reply.code(error instanceof CliPairingError ? error.statusCode : 503).send({
        error: error instanceof CliPairingError ? error.message : unavailable,
      });
    }
  };
  const requireCliPairing = () => {
    if (!cliPairing) throw new CliPairingError(503, "CLI watch pairing requires GitLab OAuth");
    return cliPairing;
  };
  const requireCliControlPairing = () => {
    if (!cliControlPairing) throw new CliPairingError(503, "Task control requires an enabled controlled runtime and GitLab OAuth");
    return cliControlPairing;
  };

  return { cliAction, requireCliPairing, requireCliControlPairing };
}
