import { afterEach, expect, it, vi } from "vitest";
import { FakeGitLab, project, signedInApp } from "./helpers/gitlab-project-connect.ts";
import type { CreateTaskInput } from "../apps/server/src/store.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("compares the latest observed outcomes without sharing task contents or inferring a backend from a route", async () => {
  const { app, store, fetcher, sessionCookie } = await signedInApp(() => new FakeGitLab());
  let access = 20;
  const authenticate = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async input => {
    if (!String(input).endsWith("/api/v4/projects/123")) return authenticate(input);
    return Response.json(project(123, "group/project", { permissions: { project_access: { access_level: access } } }));
  });
  const read = () => app.inject({ url: "/api/projects/123/execution-checks", headers: { cookie: sessionCookie } });
  const review: CreateTaskInput = {
    trigger: "SLASH_REVIEW", project: { id: 123, pathWithNamespace: "group/project" }, agent: "codex",
    mergeRequest: { iid: 4, title: "not public here", sourceBranch: "topic", targetBranch: "main" },
    headSha: "1".repeat(40), generation: 1, payload: { runnerRoute: "docker", message: "private-body" },
  };
  const receipt = (taskId: string, backend: "docker" | "substrate") => store.createAuditEvent({
    taskId, projectId: 123, action: "execution_receipt", source: "system", result: backend, detail: "a".repeat(64),
  });
  try {
    const docker = await store.createTask(review);
    await store.updateTask(docker.id, { status: "COMPLETED", reportStatus: "REPORTED", statusNoteId: "72",
      reportableHeadSha: docker.headSha, reportableGeneration: docker.generation });
    await receipt(docker.id, "docker");
    const native = await store.createTask({ ...review, headSha: "2".repeat(40), payload: { runnerSubstrateReview: true } });
    await store.updateTask(native.id, { status: "FAILED", errorMessage: "private-error" });
    await receipt(native.id, "substrate");
    const commits = await store.createTask({ ...review, trigger: "CI_COMMITS", headSha: "3".repeat(40) });
    await store.updateTask(commits.id, { status: "COMPLETED", reportStatus: "REPORTED" });
    await receipt(commits.id, "docker");
    const spoofed = await store.createTask({ ...review, trigger: "MR_FIX_PLAN",
      payload: { runnerRoute: "docker", execution: { backend: "docker", runId: "a".repeat(64) } } });
    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.json()).toMatchObject({ projectId: 123, perTrigger: 8, unassigned: 1, checks: [
      { capability: "review", docker: { taskId: docker.id, status: "passed", headSha: review.headSha },
        substrate: { taskId: native.id, status: "failed" } },
      { capability: "plan", docker: { status: "unverified" } },
      { capability: "commits", docker: { status: "unverified", taskId: commits.id } },
      { capability: "implementation", substrate: { status: "unverified" } },
    ] });
    expect(response.body).not.toMatch(/private-body|private-error|not public here|a{64}/);
    expect(response.body).not.toContain(spoofed.id);
    await store.updateTask(native.id, { status: "BLOCKED_AUTH" });
    await store.updateTask(docker.id, { reportableGeneration: 2 });
    expect((await read()).json().checks[0].docker.status).toBe("unverified");
    await receipt(docker.id, "substrate");
    const { checks, unassigned } = (await read()).json();
    expect(checks[0].docker).toEqual({ status: "unverified" });
    expect(checks[0].substrate.status).toBe("unauthorized");
    expect(unassigned).toBe(2);
    access = 10;
    const lookup = vi.spyOn(store, "listProjectTasksByTrigger");
    const denied = await read();
    expect(denied.statusCode).toBe(404);
    expect(denied.body).not.toContain(native.id);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
