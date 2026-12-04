import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import type { AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { CLI_PAIRING_CREATE_GLOBAL_LIMIT, CLI_PAIRING_CREATE_PER_TASK_LIMIT, CliPairingService, MemoryCliPairingStorage, createCliPairingStorage,
  renderCliPairingApprovalPage } from "../apps/server/src/http/cli-pairing.ts";

const baseUrl = "http://localhost:8787";
const user: AuthenticatedGitLabUser = { id: 42, username: "reader", scopes: ["read_api"], accessToken: "synthetic-oauth-do-not-export", accessTokenExpiresAt: "2099-01-01T00:00:00Z" };
const task = { id: "task-1", project: { id: 17, pathWithNamespace: "team/project" } } as Task;
const otherTask = { id: "task-2", project: { id: 17, pathWithNamespace: "team/project" } } as Task;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function fixture() {
  let clock = Date.parse("2026-10-05T01:00:00Z");
  const storage = new MemoryCliPairingStorage(() => clock);
  const auth = { enabled: true, authenticateUserId: vi.fn(async () => user as AuthenticatedGitLabUser | undefined), projectAccessLevel: vi.fn(async (): Promise<number | "unavailable"> => 20) };
  const getTask = vi.fn(async (id: string) => [task, otherTask].find((value) => value.id === id));
  const make = () => new CliPairingService({ publicBaseUrl: baseUrl, auth, getTask, storage, now: () => clock });
  return { storage, auth, getTask, service: make(), second: make(), advance: (ms: number) => { clock += ms; } };
}

async function approved(f: ReturnType<typeof fixture>) {
  const pairing = await f.service.create(task.id);
  const approval = await f.second.beginApproval(pairing.pairingId, user);
  await f.service.approve(pairing.pairingId, approval.csrfToken, user, baseUrl);
  return { pairing, approval };
}

describe("CLI watch pairing", () => {
  it("pairs across coordinators, stores only hashes and grants only Reporter watch", async () => {
    const f = fixture();
    const { pairing } = await approved(f);
    expect(new URL(pairing.verificationUri).origin).toBe(baseUrl);
    expect(pairing.verificationUri).not.toContain(pairing.pollSecret);
    const stored = (await f.storage.getPairing(pairing.pairingId))!;
    expect(stored).toContain(sha(pairing.pollSecret));
    expect(stored).not.toContain(pairing.pollSecret);
    expect(stored).not.toContain(user.accessToken);
    const response = await f.second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`);
    expect(response.status).toBe("approved");
    if (response.status !== "approved") throw new Error("Missing grant");
    expect(response.scope).toBe("task:watch");
    expect(await f.service.authenticateWatch(task.id, `Bearer ${response.watchGrant}`)).toBe(task);
    expect(f.auth.projectAccessLevel).toHaveBeenLastCalledWith(user, task.project.id);
    expect(await f.storage.getPairing(pairing.pairingId)).toBeUndefined();
    const grant = (await f.storage.getGrant(sha(response.watchGrant)))!;
    expect(grant).not.toContain(response.watchGrant);
    expect(grant).not.toContain(user.accessToken);
    expect(f.getTask.mock.calls.every(([id]) => id === task.id)).toBe(true);
  });

  it("atomically consumes an approved pairing once under concurrent polls", async () => {
    const f = fixture();
    const { pairing } = await approved(f);
    const polls = await Promise.allSettled([f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`), f.second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)]);
    expect(polls.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const denied = polls.find((r) => r.status === "rejected");
    expect(denied?.status === "rejected" && denied.reason.statusCode).toBe(410);
    await expect(f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).rejects.toMatchObject({ statusCode: 410 });
  });

  it("pending polling cannot grant watch and cannot approve with a poll secret", async () => {
    const f = fixture();
    const pairing = await f.service.create(task.id);
    await expect(f.second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).resolves.toEqual({ status: "pending", intervalSeconds: 1 });
    await expect(f.service.approve(pairing.pairingId, pairing.pollSecret, user, baseUrl)).rejects.toMatchObject({ statusCode: 403 });
    await expect(f.service.authenticateWatch(task.id, `Bearer ${pairing.pollSecret}`)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("binds approval to origin, browser identity and a one-time CSRF nonce", async () => {
    const f = fixture();
    const pairing = await f.service.create(task.id);
    const first = await f.service.beginApproval(pairing.pairingId, user);
    const current = await f.second.beginApproval(pairing.pairingId, user);
    await expect(f.service.approve(pairing.pairingId, first.csrfToken, user, baseUrl)).rejects.toMatchObject({ statusCode: 403 });
    await expect(f.service.approve(pairing.pairingId, current.csrfToken, user, "https://elsewhere.example")).rejects.toMatchObject({ statusCode: 403 });
    await expect(f.service.approve(pairing.pairingId, current.csrfToken, { ...user, id: 43 }, baseUrl)).rejects.toMatchObject({ statusCode: 403 });
    await f.service.approve(pairing.pairingId, current.csrfToken, user, baseUrl);
    await expect(f.service.approve(pairing.pairingId, current.csrfToken, user, baseUrl)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("preserves the same watch grant during a temporary access lookup failure and revokes real access loss", async () => {
    const f = fixture();
    const { pairing } = await approved(f);
    f.auth.projectAccessLevel.mockResolvedValueOnce(10);
    await expect(f.second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).rejects.toMatchObject({ statusCode: 404 });
    const grant = await f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`);
    if (grant.status !== "approved") throw new Error("Missing grant");
    await f.service.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`);
    const grantHash = sha(grant.watchGrant);
    const persisted = await f.storage.getGrant(grantHash);
    f.auth.projectAccessLevel.mockResolvedValueOnce("unavailable");
    await expect(f.second.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 503, message: "CLI watch authorization unavailable" });
    expect(await f.storage.getGrant(grantHash)).toBe(persisted);
    await expect(f.service.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).resolves.toBe(task);
    f.auth.projectAccessLevel.mockResolvedValueOnce(10);
    await expect(f.second.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 404 });
    await expect(f.service.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects cross-task grants without invalidating the legitimate task", async () => {
    const f = fixture();
    const { pairing } = await approved(f);
    const grant = await f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`);
    if (grant.status !== "approved") throw new Error("Missing grant");
    await expect(f.service.authenticateWatch("task-2", `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 401 });
    await expect(f.second.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).resolves.toBe(task);
    f.auth.authenticateUserId.mockResolvedValueOnce({ ...user, id: 43 });
    await expect(f.service.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("expires pending pairings and issued grants and requires fresh read scope", async () => {
    const f = fixture();
    const pending = await f.service.create(task.id);
    f.advance(5 * 60_000);
    await expect(f.service.poll(pending.pairingId, `Bearer ${pending.pollSecret}`)).rejects.toMatchObject({ statusCode: 410 });
    const { pairing } = await approved(f);
    const grant = await f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`);
    if (grant.status !== "approved") throw new Error("Missing grant");
    f.auth.authenticateUserId.mockResolvedValueOnce({ ...user, scopes: [] });
    await expect(f.second.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 401 });
    const next = await approved(f);
    const nextGrant = await f.service.poll(next.pairing.pairingId, `Bearer ${next.pairing.pollSecret}`);
    if (nextGrant.status !== "approved") throw new Error("Missing grant");
    f.advance(15 * 60_000);
    await expect(f.service.authenticateWatch(task.id, `Bearer ${nextGrant.watchGrant}`)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("fails closed without OAuth and on storage errors without leaking error details", async () => {
    const f = fixture();
    f.auth.enabled = false;
    await expect(f.service.create(task.id)).rejects.toMatchObject({ statusCode: 503 });
    expect(f.getTask).not.toHaveBeenCalled();
    f.auth.enabled = true;
    vi.spyOn(f.storage, "allowCreate").mockRejectedValueOnce(new Error("redis://private-password@host"));
    await expect(f.service.create(task.id)).rejects.toMatchObject({ statusCode: 503, message: "CLI watch authorization unavailable" });
    expect(createCliPairingStorage().mode).toBe("single-process");
  });

  it("rejects malformed task ids and non-watch stored scopes", async () => {
    const f = fixture();
    await expect(f.service.create(undefined as never)).rejects.toMatchObject({ statusCode: 400 });
    await expect(f.service.create("../task-1")).rejects.toMatchObject({ statusCode: 400 });
    const { pairing } = await approved(f);
    const grant = await f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`);
    if (grant.status !== "approved") throw new Error("Missing grant");
    const raw = JSON.parse((await f.storage.getGrant(sha(grant.watchGrant)))!);
    vi.spyOn(f.storage, "getGrant").mockResolvedValue(JSON.stringify({ ...raw, scope: "task:control" }));
    await expect(f.service.authenticateWatch(task.id, `Bearer ${grant.watchGrant}`)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("reconnects Redis with bounded delay without resending unfulfilled commands", async () => {
    const storage = createCliPairingStorage("redis://127.0.0.1:1");
    const client = (storage as unknown as { redis: { status: string; options: { lazyConnect: boolean; maxRetriesPerRequest: number; autoResendUnfulfilledCommands: boolean; retryStrategy: (attempt: number) => number } } }).redis;
    expect(client.status).toBe("wait");
    expect(client.options.lazyConnect).toBe(true);
    expect(client.options.maxRetriesPerRequest).toBe(1);
    expect(client.options.autoResendUnfulfilledCommands).toBe(false);
    expect(client.options.retryStrategy(1)).toBeGreaterThan(0);
    expect(client.options.retryStrategy(100)).toBeLessThanOrEqual(5_000);
    await storage.close();
  });

  it("bounds unauthenticated pairing creation and escapes server-rendered approval", async () => {
    const f = fixture();
    for (let i = 0; i < CLI_PAIRING_CREATE_PER_TASK_LIMIT; i++) await f.service.create(task.id);
    await expect(f.service.create(task.id)).rejects.toMatchObject({ statusCode: 429 });
    f.advance(60_000);
    const pairing = await f.service.create(task.id);
    const approval = await f.service.beginApproval(pairing.pairingId, user);
    const page = renderCliPairingApprovalPage({ ...approval, username: "<img src=x onerror=alert(1)>" }, "test-nonce");
    expect(page).toContain("&lt;img");
    expect(page).not.toContain("<img");
    expect(page).not.toContain(user.accessToken);
    expect(page).not.toContain(pairing.pollSecret);
    expect(page).toContain("nonce=\"test-nonce\"");
  });

  it("anonymous creation for unknown task ids neither consumes quota nor stores pairings", async () => {
    const f = fixture();
    const allow = vi.spyOn(f.storage, "allowCreate"), create = vi.spyOn(f.storage, "createPairing");
    for (let i = 0; i < 1_000; i++) await expect(f.service.create(randomUUID())).rejects.toMatchObject({ statusCode: 404, message: "Task not found" });
    expect(allow).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    await expect(f.service.create(task.id)).resolves.toMatchObject({ intervalSeconds: 1 });
  });

  it("one task exhausting its own bucket does not block pairing for another task", async () => {
    const f = fixture();
    for (let i = 0; i < CLI_PAIRING_CREATE_PER_TASK_LIMIT; i++) await f.service.create(otherTask.id);
    for (let i = 0; i < 50; i++) await expect(f.service.create(otherTask.id)).rejects.toMatchObject({ statusCode: 429 });
    const pairing = await f.service.create(task.id);
    await expect(f.second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).resolves.toEqual({ status: "pending", intervalSeconds: 1 });
  });

  it("keeps a deployment-wide ceiling that only distinct existing tasks can fill, and resets per window", async () => {
    let clock = 0;
    const storage = new MemoryCliPairingStorage(() => clock);
    for (let i = 0; i < CLI_PAIRING_CREATE_GLOBAL_LIMIT; i++) expect(await storage.allowCreate(`task-${i}`)).toBe(true);
    expect(await storage.allowCreate("task-next")).toBe(false);
    clock += 60_000;
    expect(await storage.allowCreate("task-next")).toBe(true);
    // Rejections by a full per-task bucket do not count against the ceiling.
    for (let i = 0; i < CLI_PAIRING_CREATE_PER_TASK_LIMIT * 100; i++) await storage.allowCreate("busy-task");
    for (let i = 0; i < CLI_PAIRING_CREATE_GLOBAL_LIMIT - 1 - CLI_PAIRING_CREATE_PER_TASK_LIMIT; i++) expect(await storage.allowCreate(`fresh-${i}`)).toBe(true);
  });
});
