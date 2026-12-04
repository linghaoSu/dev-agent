import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import type { AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { CLI_CONTROL_SCOPE, CliPairingService, MemoryCliPairingStorage, renderCliPairingApprovalPage, type CliScope } from "../apps/server/src/http/cli-pairing.ts";

const baseUrl = "http://localhost:8787";
const user: AuthenticatedGitLabUser = { id: 79, username: "original-user", scopes: ["api", "write_repository"], accessToken: "synthetic-control-oauth-do-not-export", accessTokenExpiresAt: "2099-01-01T00:00:00Z" };

function fixture() {
  const task = { id: "control-task", status: "RUNNING", triggerActor: { gitlabUserId: user.id }, project: { id: 17, pathWithNamespace: "team/project" } } as Task;
  const auth = { enabled: true, authenticateUserId: vi.fn(async () => user as AuthenticatedGitLabUser | undefined), projectAccessLevel: vi.fn(async (): Promise<number | "unavailable"> => 30) };
  const storage = new MemoryCliPairingStorage(), watchStorage = new MemoryCliPairingStorage();
  const authorizeControlledTask = vi.fn(async () => true);
  const getTask = vi.fn(async (id: string) => id === task.id ? task : undefined);
  const service = new CliPairingService({ publicBaseUrl: baseUrl, scope: CLI_CONTROL_SCOPE, auth, getTask, storage, authorizeControlledTask });
  const watch = new CliPairingService({ publicBaseUrl: baseUrl, auth, getTask, storage: watchStorage });
  return { service, watch, auth, task, storage, authorizeControlledTask };
}
async function grant(f: ReturnType<typeof fixture>, service: CliPairingService<CliScope> = f.service) {
  const pairing = await service.create(f.task.id), approval = await service.beginApproval(pairing.pairingId, user);
  await service.approve(pairing.pairingId, approval.csrfToken, user, baseUrl);
  const result = await service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`);
  if (result.status !== "approved") throw new Error("Missing synthetic grant");
  return { pairing, approval, result, token: result.scope === CLI_CONTROL_SCOPE ? result.controlGrant : result.watchGrant };
}

describe("independent CLI control authorization", () => {
  it("requires write OAuth for control while preserving read-only watch approval", async () => {
    const f = fixture(), readOnly = { ...user, scopes: ["read_api"] };
    const control = await f.service.create(f.task.id);
    await expect(f.service.beginApproval(control.pairingId, readOnly)).rejects.toMatchObject({ statusCode: 403 });
    expect(f.authorizeControlledTask).not.toHaveBeenCalled();
    const watch = await f.watch.create(f.task.id);
    await expect(f.watch.beginApproval(watch.pairingId, readOnly)).resolves.toMatchObject({ taskId: f.task.id });
  });
  it("requires explicit control approval, and watch/control grants cannot cross scopes", async () => {
    const f = fixture(), control = await grant(f), watch = await grant(f, f.watch);
    expect(control.result.scope).toBe(CLI_CONTROL_SCOPE);
    expect(control.result).toHaveProperty("controlGrant"); expect(control.result).not.toHaveProperty("watchGrant");
    expect(watch.result).toHaveProperty("watchGrant"); expect(watch.result).not.toHaveProperty("controlGrant");
    expect(control.pairing.verificationUri).toContain("/api/cli/control-pairings/");
    await expect(f.service.authenticateControl(f.task.id, `Bearer ${control.token}`)).resolves.toEqual({ scope: CLI_CONTROL_SCOPE, taskId: f.task.id, userId: user.id, accessLevel: 30 });
    await expect(f.service.authenticateControl(f.task.id, `Bearer ${watch.token}`)).rejects.toMatchObject({ statusCode: 401 });
    await expect(f.watch.authenticateWatch(f.task.id, `Bearer ${control.token}`)).rejects.toMatchObject({ statusCode: 401 });
    await expect(f.watch.authenticateControl(f.task.id, `Bearer ${watch.token}`)).rejects.toMatchObject({ statusCode: 401 });
    await expect(f.service.authenticateWatch(f.task.id, `Bearer ${control.token}`)).rejects.toMatchObject({ statusCode: 401 });
    expect(f.authorizeControlledTask).toHaveBeenLastCalledWith(f.task, user, "read", undefined);
  });

  it("will not grant control to Reporter, another Developer, completed or legacy tasks", async () => {
    for (const scenario of ["reporter", "another-user", "completed", "legacy"] as const) {
      const f = fixture(), pairing = await f.service.create(f.task.id);
      if (scenario === "reporter") f.auth.projectAccessLevel.mockResolvedValue(20);
      if (scenario === "another-user") f.task.triggerActor!.gitlabUserId = 80;
      if (scenario === "completed") f.task.status = "COMPLETED";
      if (scenario === "legacy") f.authorizeControlledTask.mockResolvedValue(false);
      await expect(f.service.beginApproval(pairing.pairingId, user)).rejects.toMatchObject({ statusCode: 404 });
      await expect(f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).resolves.toMatchObject({ status: "pending" });
    }
  });

  it("revalidates original identity and control capability during approval and token consumption", async () => {
    const f = fixture(), pairing = await f.service.create(f.task.id), approval = await f.service.beginApproval(pairing.pairingId, user);
    f.authorizeControlledTask.mockResolvedValue(false);
    await expect(f.service.approve(pairing.pairingId, approval.csrfToken, user, baseUrl)).rejects.toMatchObject({ statusCode: 404 });
    f.authorizeControlledTask.mockResolvedValue(true);
    await f.service.approve(pairing.pairingId, approval.csrfToken, user, baseUrl);
    f.auth.authenticateUserId.mockResolvedValueOnce({ ...user, id: 80 });
    await expect(f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).rejects.toMatchObject({ statusCode: 401 });
    expect((await f.service.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).status).toBe("approved");
  });

  it("keeps read-only outcome reconciliation after task completion without approving a new control session", async () => {
    const f = fixture(), control = await grant(f);
    f.task.status = "COMPLETED";
    await expect(f.service.authenticateControl(f.task.id, `Bearer ${control.token}`)).resolves.toMatchObject({ taskId: f.task.id, userId: user.id });
    expect(f.authorizeControlledTask).toHaveBeenLastCalledWith(f.task, user, "read", undefined);
    const next = await f.service.create(f.task.id);
    await expect(f.service.beginApproval(next.pairingId, user)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("preserves a grant during permission lookup outage and revokes real Developer access loss", async () => {
    const f = fixture(), control = await grant(f), authorization = `Bearer ${control.token}`;
    f.auth.projectAccessLevel.mockResolvedValueOnce("unavailable");
    await expect(f.service.authenticateControl(f.task.id, authorization)).rejects.toMatchObject({ statusCode: 503 });
    await expect(f.service.authenticateControl(f.task.id, authorization)).resolves.toMatchObject({ userId: user.id });
    f.auth.projectAccessLevel.mockResolvedValueOnce(20);
    await expect(f.service.authenticateControl(f.task.id, authorization)).rejects.toMatchObject({ statusCode: 404 });
    await expect(f.service.authenticateControl(f.task.id, authorization)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("keeps the grant while a running task is briefly unreadable and ends it once the task stops running", async () => {
    const f = fixture(), control = await grant(f), authorization = `Bearer ${control.token}`;
    f.task.runClaimUntil = new Date(Date.now() - 1_000).toISOString(); f.authorizeControlledTask.mockResolvedValueOnce(false);
    await expect(f.service.authenticateControl(f.task.id, authorization)).rejects.toMatchObject({ statusCode: 503 });
    await expect(f.service.authenticateControl(f.task.id, authorization)).resolves.toMatchObject({ userId: user.id });
    (f.task as { status: string }).status = "FAILED"; f.authorizeControlledTask.mockResolvedValueOnce(false);
    await expect(f.service.authenticateControl(f.task.id, authorization)).rejects.toMatchObject({ statusCode: 404 });
    await expect(f.service.authenticateControl(f.task.id, authorization)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("names control, not watch, in control authorization errors", async () => {
    const f = fixture();
    await expect(f.service.authenticateControl(f.task.id, `Bearer ${"a".repeat(43)}`)).rejects.toMatchObject({ statusCode: 401, message: "CLI control grant expired or invalid" });
    f.auth.projectAccessLevel.mockResolvedValueOnce("unavailable");
    const pairing = await f.service.create(f.task.id);
    await expect(f.service.beginApproval(pairing.pairingId, user)).rejects.toMatchObject({ statusCode: 503, message: "CLI control authorization unavailable" });
    f.auth.enabled = false;
    await expect(f.service.create(f.task.id)).rejects.toMatchObject({ statusCode: 503, message: "CLI control requires GitLab OAuth" });
  });

  it("fails closed when a control service was constructed without a trusted task capability callback", async () => {
    const f = fixture(), service = new CliPairingService({ publicBaseUrl: baseUrl, scope: CLI_CONTROL_SCOPE, auth: f.auth, getTask: async () => f.task, storage: new MemoryCliPairingStorage() });
    const pairing = await service.create(f.task.id);
    await expect(service.beginApproval(pairing.pairingId, user)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("shows the explicit control meaning and submits to the control approval route without OAuth/poll secrets", async () => {
    const f = fixture(), control = await grant(f), page = renderCliPairingApprovalPage(control.approval, "control-nonce");
    expect(page).toContain("允许接管当前任务"); expect(page).toContain("/api/cli/control-pairings/"); expect(page).toContain("/return");
    expect(page).not.toContain(user.accessToken); expect(page).not.toContain(control.pairing.pollSecret); expect(page).not.toContain(control.token);
    expect(page).toContain('nonce="control-nonce"');
  });
});
