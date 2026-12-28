import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { planArchiveContentSecurityPolicy } from "../apps/server/src/http/plan-archive.ts";
import { hashArtifactAccessToken } from "../apps/server/src/plan-artifacts.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

describe("plan source route", () => {
  it("allows only GitLab avatar origins and the action endpoint beyond the archive's own origin", () => {
    const csp = planArchiveContentSecurityPolicy("nonce-value", "https://bot.example/base/web/plans/artifact-1", [
      { actorAvatarUrl: "https://gitlab.example/uploads/user/avatar/1/a.png" },
      { actorAvatarUrl: "https://gitlab.example/uploads/user/avatar/2/b.png" },
      { actorAvatarUrl: "javascript:alert(1)" },
      { actorAvatarUrl: "/uploads/relative.png" },
      {},
    ]);
    expect(csp.split("; ")).toEqual([
      "default-src 'none'",
      "script-src 'nonce-nonce-value'",
      "style-src 'unsafe-inline'",
      "img-src 'self' data: https://gitlab.example",
      "connect-src 'self' https://bot.example",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]);
  });

  it("serves token-protected plan markdown without operator authentication", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-source-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# Plan\n\nApproved implementation plan.", "utf8");
    const store = new InMemoryStore();
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const ok = await app.inject({
        method: "GET",
        url: `/web/plans/${artifact.id}/source.md?token=raw-token`,
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["content-type"]).toContain("text/markdown");
      expect(ok.body).toBe("# Plan\n\nApproved implementation plan.");

      const badToken = await app.inject({
        method: "GET",
        url: `/web/plans/${artifact.id}/source.md?token=wrong-token`,
      });
      expect(badToken.statusCode).toBe(404);

      const missingToken = await app.inject({
        method: "GET",
        url: `/web/plans/${artifact.id}/source.md`,
      });
      expect(missingToken.statusCode).toBe(401);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("renders a durable plan archive page without exposing the source token", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-archive-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, [
      "# Plan",
      "",
      "Archive visible. **Review scope**",
      "",
      "| Step | Result |",
      "| --- | --- |",
      "| Verify | Ready |",
      "",
      "- First step",
      "",
      "```diff",
      "+ safe <code>",
      "```",
      "",
      '<script>alert("unsafe")</script>',
      "",
      '<img src=x onerror="alert(1)">',
      "",
      '[Unsafe](javascript:alert%281%29) [Encoded](javascript&#58;alert%281%29)',
      '[Safe](/guide) ![Unsafe image](data:text/html,unsafe)',
      '[Entity URL](https&#58;//good.example/?one=1&amp;two=2 "a &amp; b")',
      '![a &quot; &amp; b](https://good.example/image.png)',
      "",
      "Pixel ![tracker](https://attacker.example/pixel) and ![lan](http://127.0.0.1:8080/internal) ![](https://attacker.example/blank)",
      "",
      'Inline <img src="https://attacker.example/inline" onerror="alert(2)"> and <a href="javascript:alert(3)">raw link</a>',
      "",
      '<iframe src="https://attacker.example/frame"></iframe>',
    ].join("\n"), "utf8");
    const store = new InMemoryStore();
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorJson: { fallback: true },
    });
    await store.createIssuePlanAction({
      artifactId: artifact.id,
      projectId: 123,
      issueIid: 7,
      action: "revise",
      source: "archive",
      feedback: "tighten scope",
      resultStatus: "queued",
      resultTaskId: "task-2",
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const response = await app.inject({ method: "GET", url: `/web/plans/${artifact.id}` });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.body).toContain("CI Agent Plan Archive");
      expect(response.body).toContain("Archive visible.");
      expect(response.body).toContain('<article class="plan-markdown"><h1>Plan</h1>');
      expect(response.body).toContain("<strong>Review scope</strong>");
      expect(response.body).toContain("<table>");
      expect(response.body).toContain("<li>First step</li>");
      expect(response.body).toContain('<code class="language-diff">+ safe &lt;code&gt;');
      expect(response.body).toContain("&lt;script&gt;alert(&quot;unsafe&quot;)&lt;/script&gt;");
      expect(response.body).not.toContain('<script>alert("unsafe")');
      expect(response.body).not.toContain('<img src=x');
      expect(response.body).not.toContain('href="javascript:');
      expect(response.body).not.toContain('src="data:');
      expect(response.body).toContain('href="https://ci-agent.example/guide"');
      expect(response.body).toContain('href="https://good.example/?one=1&amp;two=2"');
      expect(response.body).not.toContain('href="https://good.example/?one=1&amp;amp;two=2"');
      expect(response.body).toContain('title="a &amp; b"');
      expect(response.body).toContain('<a href="https://good.example/image.png" rel="noopener noreferrer">Image: a &quot; &amp; b</a>');
      expect(response.body).toContain('<a href="https://attacker.example/pixel" rel="noopener noreferrer">Image: tracker</a>');
      expect(response.body).toContain('<a href="http://127.0.0.1:8080/internal" rel="noopener noreferrer">Image: lan</a>');
      expect(response.body).toContain('<a href="https://attacker.example/blank" rel="noopener noreferrer">Image: https://attacker.example/blank</a>');
      // Nothing in the plan may make the browser load a resource on its own.
      expect(response.body).not.toMatch(/<img\b/i);
      expect(response.body).not.toMatch(/<iframe\b/i);
      expect(response.body).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
      expect(response.body).not.toContain('href="javascript:');
      expect(response.body).toContain("&lt;iframe src=&quot;https://attacker.example/frame&quot;&gt;");
      const csp = String(response.headers["content-security-policy"]);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("img-src 'self' data:;");
      expect(csp).toContain("connect-src 'self' https://ci-agent.example;");
      expect(csp).toContain("frame-ancestors 'none'");
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeTruthy();
      const scripts = [...response.body.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
      expect(scripts).toEqual([`<script nonce="${nonce}">`]);
      expect(response.body).toContain('<summary>Markdown source</summary>');
      expect(response.body).toContain("tighten scope");
      expect(response.body).toContain(`/web/plans/${artifact.id}`);
      expect(response.body).toContain(`href="https://ci-agent.example/web/plannotator/${artifact.id}/"`);
      expect(response.body).not.toContain("raw-token");
      const approvals = await app.inject({ method: "GET", url: "/api/approvals" });
      expect(approvals.json().approvals[0].links.plannotatorUrl).toBe(`https://ci-agent.example/web/plannotator/${artifact.id}/`);
      expect(approvals.json().approvals[0].links.planArchiveUrl).toBe(`https://ci-agent.example/web/plans/${artifact.id}`);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("syncs fallback Plannotator feedback to the issue and queues a revised plan", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-feedback-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# Plan\n\nRevise me.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const statusReporter = {
      reportQueued: vi.fn(async () => "revision-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 777 })),
    };
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plannotator/${artifact.id}/actions`,
        payload: { action: "revise", feedback: "narrow rollout" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string; gitlabNoteId: string }>();
      expect(body.status).toBe("queued");
      expect(body.gitlabNoteId).toBe(`archive:${artifact.id}:revise`);
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      await expect(store.getTask(body.taskId)).resolves.toMatchObject({
        trigger: "ISSUE_PLAN_REVISED",
        command: { kind: "plan", action: "revise", feedback: "narrow rollout" },
        statusNoteId: "source-note",
        payload: { runnerContextReuse: { target: "issue_plan", inheritContext: true, previous: {
          source: "plan_artifact", artifactId: artifact.id, taskId: sourceTask.id, planHash: artifact.planHash,
          projectId: 123, issueIid: 7,
        } } },
      });
      await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({ statusNoteId: "source-note" });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([
        expect.objectContaining({
          artifactId: artifact.id,
          action: "revise",
          source: "archive",
          feedback: "narrow rollout",
          gitlabNoteId: body.gitlabNoteId,
          resultStatus: "queued",
          resultTaskId: body.taskId,
        }),
      ]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("syncs archive feedback to the merge request and queues a revised plan", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-mr-plan-feedback-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# MR Plan\n\nRevise me.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const statusReporter = {
      reportQueued: vi.fn(async () => "mr-revision-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-plan" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 881 })),
    };
    const sourceTask = await store.createTask({
      trigger: "MR_FIX_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: {
        iid: 45,
        title: "Fix MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      agent: "codex",
      payload: { object_kind: "note" },
      headSha: "sha-plan",
      generation: 1,
      statusNoteId: "mr-source-note",
    });
    const artifact = await store.createMergeRequestPlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-plan",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/mr-artifact/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/mr-artifact/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    try {
      const feedback = "keep the existing session\n\n<!-- ci-agent:comment-kind=review -->";
      const response = await app.inject({
        method: "POST",
        url: `/web/plans/${artifact.id}/actions`,
        payload: { action: "revise", feedback },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string; gitlabNoteId: string }>();
      expect(body.status).toBe("queued");
      expect(body.gitlabNoteId).toBe(`archive:${artifact.id}:revise`);
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      await expect(store.getTask(body.taskId)).resolves.toMatchObject({
        trigger: "MR_FIX_PLAN_REVISED",
        command: { kind: "plan", action: "revise", feedback },
        statusNoteId: "mr-source-note",
      });
      await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({ statusNoteId: "mr-source-note" });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ statusNoteId: "mr-source-note" }));
      expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();
      await expect(store.listMergeRequestPlanActions(123, 45)).resolves.toEqual([
        expect.objectContaining({
          artifactId: artifact.id,
          action: "revise",
          source: "archive",
          feedback,
          gitlabNoteId: body.gitlabNoteId,
          resultStatus: "queued",
          resultTaskId: body.taskId,
        }),
      ]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("syncs archive approval to the issue and queues implementation", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-approval-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# Plan\n\nApprove me.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const statusReporter = {
      reportQueued: vi.fn(async () => "implementation-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 778 })),
    };
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plans/${artifact.id}/actions`,
        payload: { action: "approve" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string; gitlabNoteId: string }>();
      expect(body.status).toBe("queued");
      expect(body.gitlabNoteId).toBe(`archive:${artifact.id}:approve`);
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      await expect(store.getTask(body.taskId)).resolves.toMatchObject({
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        command: { kind: "plan", action: "approve" },
        statusNoteId: "source-note",
      });
      await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({ statusNoteId: "source-note" });
      await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
        approvalStatus: "APPROVED",
        approvalNoteId: body.gitlabNoteId,
        approvedByUsername: "archive",
        implementationTaskId: body.taskId,
      });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([
        expect.objectContaining({
          artifactId: artifact.id,
          action: "approve",
          source: "archive",
          gitlabNoteId: body.gitlabNoteId,
          resultStatus: "queued",
          resultTaskId: body.taskId,
        }),
      ]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("retries a failed approved implementation from archive approval", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-approval-retry-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# Plan\n\nApprove me again.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const statusReporter = {
      reportQueued: vi.fn(async () => "retry-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 781 })),
    };
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const failedImplementation = await store.createTask({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
    });
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "implementation failed before Draft MR creation",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "alice",
      implementationTaskId: failedImplementation.id,
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plans/${artifact.id}/actions`,
        payload: { action: "approve" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{
        status: string;
        taskId: string;
        previousTaskId: string;
        retried: boolean;
        gitlabNoteId: string;
      }>();
      expect(body).toMatchObject({
        status: "queued",
        previousTaskId: failedImplementation.id,
        retried: true,
        gitlabNoteId: `archive:${artifact.id}:approve`,
      });
      expect(body.taskId).not.toBe(failedImplementation.id);
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      await expect(store.getTask(body.taskId)).resolves.toMatchObject({
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        command: { kind: "plan", action: "approve" },
        rerunReason: "plan_approved_retry",
        statusNoteId: "source-note",
      });
      await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({ statusNoteId: "source-note" });
      await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
        approvalStatus: "APPROVED",
        approvalNoteId: body.gitlabNoteId,
        approvedByUsername: "archive",
        implementationTaskId: body.taskId,
      });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([
        expect.objectContaining({
          artifactId: artifact.id,
          action: "approve",
          source: "archive",
          gitlabNoteId: body.gitlabNoteId,
          resultStatus: "queued",
          resultTaskId: body.taskId,
        }),
      ]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects archive feedback for the current approved plan artifact", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-approved-feedback-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# Plan\n\nDo not revise after approval.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 782 })),
    };
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("raw-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const implementation = await store.createTask({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      command: { kind: "plan", action: "approve" },
      payload: {},
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "alice",
      implementationTaskId: implementation.id,
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plans/${artifact.id}/actions`,
        payload: { action: "revise", feedback: "revise approved plan" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Selected plan artifact is no longer pending review",
      });
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
      await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects archive approval for a stale plan artifact", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-stale-approval-"));
    const oldSourcePath = path.join(tempDir, "old.md");
    const latestSourcePath = path.join(tempDir, "latest.md");
    await writeFile(oldSourcePath, "# Old Plan\n\nDo not approve.", "utf8");
    await writeFile(latestSourcePath, "# Latest Plan\n\nApprove this instead.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 779 })),
    };
    const oldTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const oldArtifact = await store.createIssuePlanArtifact({
      taskId: oldTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "old-plan-sha",
      sourcePath: oldSourcePath,
      sourceTokenHash: hashArtifactAccessToken("old-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/old/source.md?token=old-token",
      plannotatorUrl: "https://plannotator.example/a/old",
      plannotatorJson: { url: "https://plannotator.example/a/old" },
    });
    const latestTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    await store.createIssuePlanArtifact({
      taskId: latestTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "latest-plan-sha",
      sourcePath: latestSourcePath,
      sourceTokenHash: hashArtifactAccessToken("latest-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/latest/source.md?token=latest-token",
      plannotatorUrl: "https://plannotator.example/a/latest",
      plannotatorJson: { url: "https://plannotator.example/a/latest" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plans/${oldArtifact.id}/actions`,
        payload: { action: "approve" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Selected plan artifact is no longer the current plan",
      });
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
      await expect(store.getIssuePlanArtifact(oldArtifact.id)).resolves.toMatchObject({
        approvalStatus: "SUPERSEDED",
      });
      await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects archive feedback for a stale plan artifact", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-stale-feedback-"));
    const oldSourcePath = path.join(tempDir, "old.md");
    const latestSourcePath = path.join(tempDir, "latest.md");
    await writeFile(oldSourcePath, "# Old Plan\n\nDo not revise.", "utf8");
    await writeFile(latestSourcePath, "# Latest Plan\n\nRevise this instead.", "utf8");
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 780 })),
    };
    const oldTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const oldArtifact = await store.createIssuePlanArtifact({
      taskId: oldTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "old-plan-sha",
      sourcePath: oldSourcePath,
      sourceTokenHash: hashArtifactAccessToken("old-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/old/source.md?token=old-token",
      plannotatorUrl: "https://plannotator.example/a/old",
      plannotatorJson: { url: "https://plannotator.example/a/old" },
    });
    const latestTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    await store.createIssuePlanArtifact({
      taskId: latestTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "latest-plan-sha",
      sourcePath: latestSourcePath,
      sourceTokenHash: hashArtifactAccessToken("latest-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/latest/source.md?token=latest-token",
      plannotatorUrl: "https://plannotator.example/a/latest",
      plannotatorJson: { url: "https://plannotator.example/a/latest" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner() as unknown as DockerAgentRunner,
      gitlabClient,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plannotator/${oldArtifact.id}/actions`,
        payload: { action: "revise", feedback: "revise stale plan" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Selected plan artifact is no longer the current plan",
      });
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
      await expect(store.getIssuePlanArtifact(oldArtifact.id)).resolves.toMatchObject({
        approvalStatus: "SUPERSEDED",
      });
      await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([]);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns current pending issue and merge request approvals for the web console", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-approvals-api-"));
    const sourcePath = path.join(tempDir, "source.md");
    await writeFile(sourcePath, "# Plan\n\nPending approval.", "utf8");
    const store = new InMemoryStore();
    const issueTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: {
        id: 123,
        pathWithNamespace: "group/project",
        webUrl: "https://gitlab.example/group/project",
      },
      issue: {
        iid: 7,
        title: "Plan rollout",
        state: "opened",
        webUrl: "https://gitlab.example/group/project/-/issues/7",
      },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const issueArtifact = await store.createIssuePlanArtifact({
      taskId: issueTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "issue-plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("issue-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/issue/source.md?token=issue-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/issue",
      plannotatorJson: { url: "https://ci-agent.example/web/plannotator/issue" },
    });
    const approvedTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 8, title: "Approved", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const approvedArtifact = await store.createIssuePlanArtifact({
      taskId: approvedTask.id,
      projectId: 123,
      issueIid: 8,
      planHash: "approved-plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("approved-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/approved/source.md?token=approved-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/approved",
      plannotatorJson: { url: "https://ci-agent.example/web/plannotator/approved" },
    });
    await store.approveIssuePlanArtifact({
      artifactId: approvedArtifact.id,
      approvalNoteId: "note-1",
      implementationTaskId: "implementation-task",
    });
    const mrTask = await store.createTask({
      trigger: "MR_FIX_PLAN",
      project: {
        id: 456,
        pathWithNamespace: "group/other",
        webUrl: "https://gitlab.example/group/other",
      },
      mergeRequest: {
        iid: 9,
        title: "Fix branch",
        sourceBranch: "feature",
        targetBranch: "main",
        webUrl: "https://gitlab.example/group/other/-/merge_requests/9",
      },
      agent: "codex",
      payload: { object_kind: "note" },
      headSha: "sha-plan",
      generation: 1,
    });
    const mrArtifact = await store.createMergeRequestPlanArtifact({
      taskId: mrTask.id,
      projectId: 456,
      mergeRequestIid: 9,
      headSha: "sha-plan",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-plan-sha",
      sourcePath,
      sourceTokenHash: hashArtifactAccessToken("mr-token"),
      publicSourceUrl: "https://ci-agent.example/web/plans/mr/source.md?token=mr-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/mr",
      plannotatorJson: { pending: true },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/approvals",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ approvals: Array<{ id: string; type: string; links: Record<string, unknown>; target: Record<string, unknown> }> }>();
      expect(body.approvals.map((approval) => approval.id)).toEqual(expect.arrayContaining([issueArtifact.id, mrArtifact.id]));
      expect(body.approvals.map((approval) => approval.id)).not.toContain(approvedArtifact.id);
      expect(body.approvals.find((approval) => approval.id === issueArtifact.id)).toMatchObject({
        type: "issue",
        links: {
          planArchiveUrl: `https://ci-agent.example/web/plans/${issueArtifact.id}`,
          gitlabTargetUrl: "https://gitlab.example/group/project/-/issues/7",
          plannotatorPending: false,
        },
        target: {
          kind: "issue",
          iid: 7,
          title: "Plan rollout",
        },
      });
      expect(body.approvals.find((approval) => approval.id === mrArtifact.id)).toMatchObject({
        type: "merge_request",
        links: {
          planArchiveUrl: `https://ci-agent.example/web/plans/${mrArtifact.id}`,
          gitlabTargetUrl: "https://gitlab.example/group/other/-/merge_requests/9",
          plannotatorPending: true,
        },
        target: {
          kind: "merge_request",
          iid: 9,
          sourceBranch: "feature",
          targetBranch: "main",
        },
      });

      // Publishing a second head does not overwrite the first head's archive.
      await store.upsertMergeRequestLifecycle({
        projectId: 456, mergeRequestIid: 9, generation: 1, headSha: "new-head",
        status: "OPEN", containerId: "", workspacePath: "",
      });
      const revisedTask = await store.createTask({
        trigger: "MR_FIX_PLAN", project: mrTask.project, mergeRequest: mrTask.mergeRequest,
        agent: mrTask.agent, payload: mrTask.payload, headSha: "new-head", generation: 1,
      });
      const revised = await store.createMergeRequestPlanArtifact({
        ...mrArtifact, id: "new-plan", taskId: revisedTask.id, headSha: "new-head", sourceTokenHash: hashArtifactAccessToken("new-token"),
      });
      const pendingIds = async () => (await app.inject({ method: "GET", url: "/api/approvals" }))
        .json<{ approvals: { id: string }[] }>().approvals.map(entry => entry.id).sort();
      expect(await pendingIds()).toEqual([issueArtifact.id, revised.id].sort());
      await store.approveMergeRequestPlanArtifact({
        artifactId: revised.id, approvalNoteId: "new-approval", implementationTaskId: "new-implementation",
      });
      const archive = await app.inject({ method: "GET", url: "/web/plans/" + revised.id });
      expect(archive.statusCode).toBe(200);
      expect(archive.body).toContain('href="https://ci-agent.example/?task=new-implementation"');
      expect(archive.body).toContain("does not match the approved version");
      expect(await pendingIds()).toEqual([issueArtifact.id]);
      expect(await store.getMergeRequestPlanArtifact(mrArtifact.id)).toBeDefined();
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): Pick<DockerAgentRunner, "ensurePersistentContainer" | "stopPersistentContainer"> {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}
