import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";
import { parseBrowserBundle, stageBrowserBundle } from "../apps/server/src/runtime/substrate/browser-artifacts.ts";
import { describe, expect, it, vi } from "vitest";
import { readFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { AgentLog, AgentTokenUsageSummary } from "../packages/shared/src/index.ts";

describe("task log API presentation", () => {
  /**
   * Regression for task b8f39ca7. The runner writes stdout in chunks, so a
   * large `item.completed` frame arrives as TWO log rows. Compacting each row
   * on its own left the first half unparseable (cut at the plain-text limit,
   * with a truncation marker appended) and the second half starting mid-string.
   *
   * That single corruption caused both user-visible symptoms: the web
   * transcript showed an unreadable `malformed_json` blob, and — because the
   * destroyed frame was the completion for a command — the matching
   * `item.started` never got its result, so a command that had finished long
   * ago was still rendered as 运行中.
   */
  it("reassembles a JSON frame the runner split across two log rows", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: "2026-06-16T00:00:00.000Z" });

    // A completion frame far bigger than the plain-text limit, split at an
    // arbitrary byte the way a chunked pipe would split it.
    const frame = `${JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_13",
        type: "command_execution",
        command: "codegraph explore",
        aggregated_output: `head-${"y".repeat(60_000)}-tail`,
        exit_code: 0,
        status: "completed",
      },
    })}\n`;
    const cut = 16_000;
    await store.addLog(task.id, "stdout", frame.slice(0, cut));
    await store.addLog(task.id, "stdout", frame.slice(cut));

    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const logs = detail.json<{ logs: AgentLog[] }>().logs;
      const combined = logs.map((log) => log.message).join("");

      // Every non-empty line the API serves must be a whole frame.
      for (const line of combined.split("\n").filter((value) => value.trim())) {
        expect(() => JSON.parse(line) as unknown).not.toThrow();
      }

      const frames = combined
        .split("\n")
        .filter((value) => value.trim())
        .map((value) => JSON.parse(value) as {
          type: string;
          item?: { id?: string; status?: string; exit_code?: number; aggregated_output?: string };
        });

      // The completion survives, so the transcript can pair it with its start
      // and stop showing the command as running.
      const completion = frames.find((value) => value.item?.id === "item_13");
      expect(completion?.type).toBe("item.completed");
      expect(completion?.item?.status).toBe("completed");
      expect(completion?.item?.exit_code).toBe(0);
      // The oversized field is still capped — that is what keeps the payload
      // small — but the cap now lands INSIDE the string field, leaving the
      // frame around it valid, instead of slicing the frame itself in half.
      expect(completion?.item?.aggregated_output).toContain("head-");
      expect(completion?.item?.aggregated_output).toContain("chars for API response");
      expect(completion?.item?.aggregated_output).not.toContain("-tail");
    } finally {
      await app.close();
    }
  });

  /**
   * A stdout chunk is not newline-aligned, so one row routinely carries a
   * COMPLETE frame plus the start of the next (`A\n{B…`). The reassembly
   * writes that row once with A, then again when B's remainder arrives — and
   * replacing on the second write silently dropped A. Whatever A was (an
   * assistant message, a token-usage frame, or the `item.completed` whose
   * loss leaves a finished command stuck at 运行中) vanished from the API.
   */
  it("keeps a complete frame that shared a chunk with the next frame's prefix", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });

    const frameA = JSON.stringify({ type: "item.completed", item: { id: "item_a", type: "agent_message", text: "conclusion A" } });
    const frameB = JSON.stringify({ type: "item.completed", item: { id: "item_b", type: "command_execution", command: "git diff", exit_code: 0, status: "completed" } });
    const stream = `${frameA}\n${frameB}\n`;
    // Cut mid-B, so row 1 holds all of A plus B's prefix.
    const cut = frameA.length + 1 + 20;
    await store.addLog(task.id, "stdout", stream.slice(0, cut));
    await store.addLog(task.id, "stdout", stream.slice(cut));

    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const combined = detail.json<{ logs: AgentLog[] }>().logs.map((log) => log.message).join("");
      const ids = combined
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => (JSON.parse(line) as { item?: { id?: string } }).item?.id);

      // Both frames survive, each exactly once.
      expect(ids).toEqual(["item_a", "item_b"]);
    } finally {
      await app.close();
    }
  });

  /**
   * A chunk can BOTH complete a carried-over frame and carry a whole new one.
   * Appending all of it to the row the first frame started on gave the new
   * frame that row's older timestamp and left its own row empty, so command
   * durations, turn timings and the live phase read off a time it never had.
   * Only the completing frame belongs to the earlier row.
   */
  it("attributes a new frame in a continuation chunk to its own row", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });

    const frameB = JSON.stringify({ type: "item.completed", item: { id: "item_b", type: "agent_message", text: "B" } });
    const frameC = JSON.stringify({ type: "item.completed", item: { id: "item_c", type: "agent_message", text: "C" } });
    const cut = Math.floor(frameB.length / 2);
    await store.addLog(task.id, "stdout", frameB.slice(0, cut));
    // stderr between the halves: an independent pipe, and it must keep its
    // place in the returned order rather than being reordered past C.
    await store.addLog(task.id, "stderr", "warning: rate limited\n");
    await store.addLog(task.id, "stdout", `${frameB.slice(cut)}\n${frameC}\n`);

    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const logs = detail.json<{ logs: AgentLog[] }>().logs;
      const stored = await store.getLogs(task.id);
      const idOf = (message: string) =>
        message.split("\n").filter((line) => line.trim())
          .map((line) => (JSON.parse(line) as { item?: { id?: string } }).item?.id);

      expect(logs).toHaveLength(3);
      // B completes on the row it started on; C stays on the row it arrived on.
      expect(idOf(logs[0]!.message)).toEqual(["item_b"]);
      expect(logs[1]!.stream).toBe("stderr");
      expect(idOf(logs[2]!.message)).toEqual(["item_c"]);
      // C keeps the timestamp of the row it ARRIVED on. That row is row 3,
      // whose stored timestamp is the ground truth here — reading C off row 1
      // was the bug.
      expect(logs[2]!.timestamp).toBe(stored[2]!.timestamp);
      expect(logs[0]!.timestamp).toBe(stored[0]!.timestamp);
    } finally {
      await app.close();
    }
  });

  /**
   * Same hazard on the presentation path: plain newline-less stdout was held
   * as a pending frame, so the next chunk was concatenated onto it and the
   * frame became unparseable text on the older row, leaving its own row empty.
   */
  it("does not let newline-less plain stdout swallow the next frame", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });

    const frame = JSON.stringify({ type: "item.completed", item: { id: "item_c", type: "agent_message", text: "C" } });
    await store.addLog(task.id, "stdout", "progress");
    await store.addLog(task.id, "stderr", "warning: rate limited\n");
    await store.addLog(task.id, "stdout", `${frame}\n`);

    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const logs = detail.json<{ logs: AgentLog[] }>().logs;

      expect(logs[0]!.message.trim()).toBe("progress");
      // The frame stays whole, on the row it arrived on.
      expect((JSON.parse(logs[2]!.message.trim()) as { item: { id: string } }).item.id).toBe("item_c");
    } finally {
      await app.close();
    }
  });

  /**
   * A frame large enough to span three chunks passes through the continuation
   * path still incomplete. Resetting the owner row on each pass landed the
   * finished frame on the MIDDLE chunk's row, with that row's timestamp, and
   * left the row it actually started on empty.
   */
  it("keeps a frame split across three chunks on the row it started on", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });

    const frame = JSON.stringify({ type: "item.completed", item: { id: "item_big", type: "agent_message", text: "x".repeat(60) } });
    const first = Math.floor(frame.length / 3);
    const second = Math.floor((frame.length * 2) / 3);
    await store.addLog(task.id, "stdout", frame.slice(0, first));
    await store.addLog(task.id, "stdout", frame.slice(first, second));
    await store.addLog(task.id, "stdout", `${frame.slice(second)}\n`);

    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const logs = detail.json<{ logs: AgentLog[] }>().logs;
      const stored = await store.getLogs(task.id);

      // The whole frame lands on row 1 — the row it started on — not row 2.
      expect((JSON.parse(logs[0]!.message.trim()) as { item: { id: string } }).item.id).toBe("item_big");
      expect(logs[0]!.timestamp).toBe(stored[0]!.timestamp);
      expect(logs[1]!.message).toBe("");
      expect(logs[2]!.message).toBe("");
    } finally {
      await app.close();
    }
  });

  /**
   * One chunk can BOTH finish the carried-over frame and open a new one. The
   * owner row is carried through only while the SAME frame is still being
   * assembled; once it completes, the tail is a new frame that started on this
   * row and must keep this row's timestamp.
   */
  it("gives a frame opened in a continuation chunk its own row", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });

    const frameB = JSON.stringify({ type: "item.completed", item: { id: "item_b", type: "agent_message", text: "B" } });
    const frameC = JSON.stringify({ type: "item.completed", item: { id: "item_c", type: "agent_message", text: "c".repeat(40) } });
    const bCut = Math.floor(frameB.length / 2);
    const cCut = Math.floor(frameC.length / 2);
    await store.addLog(task.id, "stdout", frameB.slice(0, bCut));
    // Completes B, then opens C.
    await store.addLog(task.id, "stdout", `${frameB.slice(bCut)}\n${frameC.slice(0, cCut)}`);
    await store.addLog(task.id, "stdout", `${frameC.slice(cCut)}\n`);

    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const logs = detail.json<{ logs: AgentLog[] }>().logs;
      const stored = await store.getLogs(task.id);
      const idOf = (message: string) => (JSON.parse(message.trim()) as { item: { id: string } }).item.id;

      expect(idOf(logs[0]!.message)).toBe("item_b");
      // C started on row 2, so it lands there with row 2's timestamp.
      expect(idOf(logs[1]!.message)).toBe("item_c");
      expect(logs[1]!.timestamp).toBe(stored[1]!.timestamp);
      expect(logs[2]!.message).toBe("");
    } finally {
      await app.close();
    }
  });

  it("compacts large Codex command outputs without rewriting stored logs", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: "2026-06-16T00:00:00.000Z",
      runOwner: "stale-worker",
      runClaimUntil: "2026-06-16T00:30:00.000Z",
      workerPhase: "REPORTING",
    });
    const hugeOutput = `start-${"x".repeat(12_000)}-end`;
    await store.addLog(task.id, "stdout", `${JSON.stringify({
      type: "item.completed",
      item: {
        type: "command_execution",
        command: "git diff",
        aggregated_output: hugeOutput,
        exit_code: 0,
        status: "completed",
      },
    })}\n`);
    await store.addLog(task.id, "stdout", `${JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        text: "final review summary",
      },
    })}\n`);
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const body = detail.json<{
        task: { runOwner?: string; runClaimUntil?: string; workerPhase?: string };
        logs: AgentLog[];
        tokenUsage: AgentTokenUsageSummary;
      }>();
      const compactedFrame = JSON.parse(body.logs[0]?.message.trim() ?? "{}") as {
        item?: { aggregated_output?: string };
      };
      const storedLogs = await store.getLogs(task.id);

      expect(detail.statusCode).toBe(200);
      expect(body.task.runOwner).toBeUndefined();
      expect(body.task.runClaimUntil).toBeUndefined();
      expect(body.task.workerPhase).toBeUndefined();
      expect(compactedFrame.item?.aggregated_output).toContain("start-");
      expect(compactedFrame.item?.aggregated_output).toContain("truncated");
      expect(compactedFrame.item?.aggregated_output).not.toContain("-end");
      expect(body.logs[1]?.message).toContain("final review summary");
      expect(body.tokenUsage.samples).toEqual([]);
      expect(storedLogs[0]?.message).toContain("-end");

      const list = await app.inject({ method: "GET", url: "/api/tasks" });
      expect(list.json<{ tasks: Array<{ runOwner?: string }> }>().tasks[0]?.runOwner).toBeUndefined();

      const logs = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/logs` });
      expect(logs.json<{ logs: AgentLog[] }>().logs[0]?.message).toContain("truncated");
    } finally {
      await app.close();
    }
  });

  it("returns token usage derived from full task logs with previous task baseline", async () => {
    const store = new InMemoryStore();
    const previous = await store.createTask({
      trigger: "ISSUE_PLAN_REVISED",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 26 },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    await store.updateTask(previous.id, { status: "COMPLETED" });
    const task = await store.createTask({
      trigger: "ISSUE_PLAN_REVISED",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 26 },
      agent: "codex",
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: { source: "task", taskId: previous.id },
        },
      },
    });
    await store.addLog(previous.id, "stdout", `${JSON.stringify({
      type: "turn.completed",
      thread_id: "session-1",
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    })}\n`);
    await store.addLog(task.id, "stdout", `${JSON.stringify({
      type: "turn.completed",
      thread_id: "session-1",
      usage: { input_tokens: 140, output_tokens: 65, cached_input_tokens: 10, total_tokens: 205 },
    })}\n`);
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const body = detail.json<{ tokenUsage: AgentTokenUsageSummary }>();

      expect(detail.statusCode).toBe(200);
      expect(body.tokenUsage.total).toEqual({
        inputTokens: 40,
        outputTokens: 15,
        cachedInputTokens: 10,
        totalTokens: 55,
      });
      expect(body.tokenUsage.samples).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it.skipIf(!process.env.WEBTTY_TEST_CHROMIUM || !process.env.CONSOLE_VISUAL_ARTIFACTS)("serves a real Chromium shot on the completed native task only", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "native-screenshot-"));
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW", agent: "codex",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      payload: { runnerSubstrateReview: true },
    });
    const app = await createEnforceServerApp({
      config: { ...createConfig(), browserArtifactRoot: root },
      store, queue: createQueue(), runner: createRunner() as unknown as DockerAgentRunner,
    });
    try {
      const server = createServer((req, res) => {
        if (req.url === "/ready") return res.writeHead(204).end();
        res.writeHead(200, { "content-type": "text/html" }).end(
          '<h1>Sample</h1><script>window.onload=()=>requestAnimationFrame(()=>fetch("/ready"))</script>',
        );
      });
      const ready = new Promise<void>(resolve => {
        server.on("request", req => { if (req.url === "/ready") resolve(); });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No browser fixture socket");
      const origin = "http://127.0.0.1:" + address.port;
      const profile = path.join(root, "profile");
      const child = spawn(process.env.WEBTTY_TEST_CHROMIUM!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        ...consoleVisualChromeArgs, "--user-data-dir=" + profile, origin + "/"], { stdio: "ignore" });
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([ready, closed.then(() => { throw new Error("Chromium exited before ready"); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No browser receipt")), 15000); })]);
        await captureConsoleVisual(profile, origin, "native-browser", "page.png", undefined, { width: 600, height: 360 });
      } finally {
        clearTimeout(timer);
        child.kill();
        server.close();
        await closed;
      }
      const png = await readFile(path.join(process.env.CONSOLE_VISUAL_ARTIFACTS!, "native-browser", "page.png"));
      const bundle = parseBrowserBundle({ version: 1, targetSha: "a".repeat(40), operations: [
        { action: "screenshot", status: "ok", timestamp: new Date().toISOString(), pngBase64: png.toString("base64") },
      ] });
      expect(Boolean(bundle)).toBe(true);
      const staged = await stageBrowserBundle(root, { taskId: task.id, runId: "run-1", actorUid: "actor-1" }, bundle!);
      try { expect(await staged.commit()).toBe("accepted"); } finally { await staged.dispose(); }
      await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
      // A retained Docker task on this MR must not be able to shadow the signed native preview.
      await mkdir(path.join(root, "mr", "123", "45", task.id), { recursive: true });
      const detail = await app.inject({ method: "GET", url: "/api/tasks/" + task.id });
      expect(detail.statusCode).toBe(200);
      const url = detail.json().browserArtifacts.operations[0].screenshotUrl;
      expect(url).toContain("/api/tasks/" + task.id + "/browser-artifacts/file");
      const image = await app.inject({ method: "GET", url });
      expect(image.statusCode).toBe(200);
      expect(image.rawPayload.equals(png)).toBe(true);
      expect((await app.inject({ method: "GET", url: url.replace(task.id, "other") })).statusCode).toBe(404);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("returns operationId browser artifact previews and rejects escaped files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-artifacts-"));
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 33 },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const sessionDir = path.join(root, task.id, "sessions", "session-1");
    await mkdir(path.join(sessionDir, "screenshots"), { recursive: true });
    await mkdir(path.join(sessionDir, "videos"), { recursive: true });
    await writeFile(path.join(root, task.id, "manifest.json"), JSON.stringify({ sessions: ["session-1"] }));
    await writeFile(path.join(sessionDir, "timeline.jsonl"), `${JSON.stringify({
      operationId: "op_1_abcd",
      timestamp: "2026-07-07T00:00:00.000Z",
      videoTimeMs: 1200,
      action: "click",
      url: "http://app.test",
      status: "succeeded",
      screenshotPath: "sessions/session-1/screenshots/op_1_abcd.png",
      videoPath: "sessions/session-1/videos/session.mp4",
    })}\n${JSON.stringify({
      operationId: "op_1_abcd",
      timestamp: "2026-07-07T00:00:00.000Z",
      videoTimeMs: 1200,
      action: "click",
      screenshotPath: "sessions/session-1/screenshots/op_1_abcd.png",
      videoPath: "sessions/session-1/videos/session.mp4",
    })}\n${JSON.stringify({
      operationId: "op_custom",
      timestamp: "2026-07-07T00:00:01.000Z",
      screenshotPath: "screenshots/custom.png",
      videoPath: "videos/session.webm",
    })}\n${JSON.stringify({ operationId: "bad", screenshotPath: "../../secret.png" })}\n`);
    await writeFile(path.join(sessionDir, "screenshots", "op_1_abcd.png"), "png");
    await writeFile(path.join(sessionDir, "screenshots", "custom.png"), "custom");
    await writeFile(path.join(sessionDir, "videos", "session.mp4"), "mp4");
    await writeFile(path.join(sessionDir, "videos", "session.webm"), "webm");
    await writeFile(path.join(root, task.id, "notes.txt"), "private");
    await writeFile(path.join(root, "host-secret.png"), "host-secret");
    await symlink(path.join(root, "host-secret.png"), path.join(sessionDir, "screenshots", "linked.png"));
    await writeFile(path.join(sessionDir, "timeline.jsonl"), `${JSON.stringify({
      operationId: "op_linked",
      timestamp: "2026-07-07T00:00:02.000Z",
      screenshotPath: "screenshots/linked.png",
    })}\n`, { flag: "a" });
    const app = await createEnforceServerApp({
      config: { ...createConfig(), browserArtifactRoot: root },
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const body = detail.json<{ browserArtifacts: { available: boolean; operations: Array<{ operationId: string; screenshotUrl?: string; videoUrl?: string; videoTimeMs?: number }> } }>();

      expect(detail.statusCode).toBe(200);
      expect(body.browserArtifacts.available).toBe(true);
      expect(body.browserArtifacts.operations[0]).toMatchObject({
        operationId: "op_1_abcd",
        videoTimeMs: 1200,
      });
      expect(body.browserArtifacts.operations[0]?.screenshotUrl).toContain("op_1_abcd.png");
      expect(body.browserArtifacts.operations.filter((operation) => operation.operationId === "op_1_abcd")).toHaveLength(1);
      expect(body.browserArtifacts.operations.find((operation) => operation.operationId === "bad")?.screenshotUrl).toBeUndefined();
      expect(body.browserArtifacts.operations.find((operation) => operation.operationId === "op_linked")?.screenshotUrl).toBeUndefined();

      const image = await app.inject({ method: "GET", url: body.browserArtifacts.operations[0]?.screenshotUrl ?? "" });
      expect(image.statusCode).toBe(200);
      expect(image.headers["content-type"]).toContain("image/png");

      const customImage = await app.inject({
        method: "GET",
        url: body.browserArtifacts.operations.find((operation) => operation.operationId === "op_custom")?.screenshotUrl ?? "",
      });
      expect(customImage.statusCode).toBe(200);
      expect(customImage.payload).toBe("custom");

      const video = await app.inject({
        method: "GET",
        url: body.browserArtifacts.operations[0]?.videoUrl ?? "",
        headers: { range: "bytes=1-2" },
      });
      expect(video.statusCode).toBe(206);
      expect(video.headers["content-type"]).toBe("video/mp4");
      expect(video.headers["content-range"]).toBe("bytes 1-2/3");
      expect(video.payload).toBe("p4");

      const webm = await app.inject({
        method: "GET",
        url: body.browserArtifacts.operations.find((operation) => operation.operationId === "op_custom")?.videoUrl ?? "",
        headers: { range: "bytes=1-2" },
      });
      expect(webm.statusCode).toBe(206);
      expect(webm.headers["content-type"]).toBe("video/webm");
      expect(webm.headers["content-range"]).toBe("bytes 1-2/4");
      expect(webm.payload).toBe("eb");

      const escaped = await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/browser-artifacts/file?path=${encodeURIComponent("../secret.png")}`,
      });
      expect(escaped.statusCode).toBe(404);

      const manifest = await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/browser-artifacts/file?path=${encodeURIComponent("manifest.json")}`,
      });
      expect(manifest.statusCode).toBe(404);

      const timeline = await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/browser-artifacts/file?path=${encodeURIComponent("sessions/session-1/timeline.jsonl")}`,
      });
      expect(timeline.statusCode).toBe(404);

      const arbitrary = await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/browser-artifacts/file?path=${encodeURIComponent("notes.txt")}`,
      });
      expect(arbitrary.statusCode).toBe(404);

      const linked = await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/browser-artifacts/file?path=${encodeURIComponent("sessions/session-1/screenshots/linked.png")}`,
      });
      expect(linked.statusCode).toBe(404);
      expect(linked.payload).not.toContain("host-secret");
    } finally {
      await app.close();
    }
  });

  it("returns and downloads browser artifacts from the MR-scoped task directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-artifacts-"));
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 321, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 54, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    const taskDir = path.join(root, "mr", "321", "54", task.id);
    const sessionDir = path.join(taskDir, "sessions", "session-1");
    const screenshotPath = "sessions/session-1/screenshots/op_mr.png";
    await mkdir(path.dirname(path.join(taskDir, screenshotPath)), { recursive: true });
    await writeFile(path.join(taskDir, "manifest.json"), JSON.stringify({ sessions: ["session-1"] }));
    await writeFile(path.join(sessionDir, "timeline.jsonl"), `${JSON.stringify({
      operationId: "op_mr",
      timestamp: "2026-08-20T00:00:00.000Z",
      action: "screenshot",
      screenshotPath,
    })}\n`);
    await writeFile(path.join(taskDir, screenshotPath), "mr-png");
    const app = await createEnforceServerApp({
      config: { ...createConfig(), browserArtifactRoot: root },
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const body = detail.json<{
        browserArtifacts: {
          available: boolean;
          operations: Array<{ operationId: string; screenshotUrl?: string }>;
        };
      }>();

      expect(detail.statusCode).toBe(200);
      expect(body.browserArtifacts.available).toBe(true);
      expect(body.browserArtifacts.operations).toHaveLength(1);
      expect(body.browserArtifacts.operations[0]).toMatchObject({
        operationId: "op_mr",
        screenshotUrl: expect.stringContaining("op_mr.png"),
      });

      const screenshot = await app.inject({
        method: "GET",
        url: body.browserArtifacts.operations[0]?.screenshotUrl ?? "",
      });
      expect(screenshot.statusCode).toBe(200);
      expect(screenshot.headers["content-type"]).toContain("image/png");
      expect(screenshot.payload).toBe("mr-png");
    } finally {
      await app.close();
    }
  });

  it("ignores invalid browser artifact manifests and caps timeline operations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-artifacts-"));
    const store = new InMemoryStore();
    const brokenTask = await store.createTask({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 33 },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    await mkdir(path.join(root, brokenTask.id), { recursive: true });
    await writeFile(path.join(root, brokenTask.id, "manifest.json"), "{");

    const busyTask = await store.createTask({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 34 },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const sessionDir = path.join(root, busyTask.id, "sessions", "session-1");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(root, busyTask.id, "manifest.json"), JSON.stringify({ sessions: ["session-1"] }));
    await writeFile(
      path.join(sessionDir, "timeline.jsonl"),
      Array.from({ length: 1001 }, (_, index) =>
        JSON.stringify({ operationId: `op_${index}`, timestamp: `2026-07-07T00:00:${String(index).padStart(2, "0")}.000Z` })
      ).join("\n"),
    );

    const app = await createEnforceServerApp({
      config: { ...createConfig(), browserArtifactRoot: root },
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const broken = await app.inject({ method: "GET", url: `/api/tasks/${brokenTask.id}` });
      expect(broken.statusCode).toBe(200);
      expect(broken.json<{ browserArtifacts: { available: boolean } }>().browserArtifacts.available).toBe(false);

      const busy = await app.inject({ method: "GET", url: `/api/tasks/${busyTask.id}` });
      const body = busy.json<{ browserArtifacts: { operations: Array<{ operationId: string }> } }>();
      expect(busy.statusCode).toBe(200);
      expect(body.browserArtifacts.operations).toHaveLength(1000);
      expect(body.browserArtifacts.operations.at(-1)?.operationId).toBe("op_999");
    } finally {
      await app.close();
    }
  });

  it("exposes the persisted review parse failure on the task detail API", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    const reviewParseFailure = {
      kind: "both" as const,
      parseErrors: 1,
      schemaErrors: 2,
      details: [
        { kind: "parse" as const, message: "Unexpected token }", rawPreview: "{\"comments\":[],}" },
        { kind: "schema" as const, message: "Expected string, received number", path: "changeSummary" },
      ],
      detectedAt: "2026-08-07T00:00:00.000Z",
    };
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: "2026-08-07T00:00:00.000Z",
      reviewExtractionFunnel: { candidateBlocks: 3, parsedBlocks: 2, extractedComments: 1 },
      reviewParseFailure,
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const body = detail.json<{ task: { reviewParseFailure?: typeof reviewParseFailure } }>();

      expect(detail.statusCode).toBe(200);
      expect(body.task.reviewParseFailure).toEqual(reviewParseFailure);
    } finally {
      await app.close();
    }
  });

  /**
   * `codex exec --json` projects the ROOT thread only: a delegation reaches
   * the transcript as a `wait` frame with empty receivers, prompt and states
   * (all 140 live `collab_tool_call` frames across 22 tasks look like this).
   * The child thread writes its own rollout file naming the root as its
   * parent, and the API recovers it from there — without this the operator
   * can see that a subagent ran but nothing about what it did.
   */
  it("serves recovered subagent work only for the Codex task", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    const threadId = "019f6a3a-65ba-7413-aaee-1d96581782ac";
    await store.addLog(task.id, "stdout", `${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`);
    const otherTask = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: task.project,
      mergeRequest: { iid: 46, sourceBranch: "feature", targetBranch: "main" },
      agent: "opencode",
      payload: { object_kind: "merge_request" },
    });
    await store.addLog(otherTask.id, "stdout", `${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`);
    await store.addLog(task.id, "stdout", `${JSON.stringify({
      type: "item.completed",
      item: { id: "item_15", type: "collab_tool_call", tool: "wait", sender_thread_id: threadId, receiver_thread_ids: [], prompt: null, agents_states: {}, status: "completed" },
    })}\n`);

    // The child rollout must sit inside the task's own time window and in the
    // matching YYYY/MM/DD directory — the reader prunes by both, so that a
    // resumed session's later children never leak into an earlier task.
    const spawnedAt = new Date(Date.parse(task.createdAt) + 1_000);
    const stamp = spawnedAt.toISOString();
    const codexHome = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    const sessions = path.join(
      codexHome,
      "sessions",
      String(spawnedAt.getUTCFullYear()),
      String(spawnedAt.getUTCMonth() + 1).padStart(2, "0"),
      String(spawnedAt.getUTCDate()).padStart(2, "0"),
    );
    await mkdir(sessions, { recursive: true });
    await writeFile(path.join(sessions, "rollout-child.jsonl"), [
      JSON.stringify({
        timestamp: stamp,
        type: "session_meta",
        payload: { id: "child-a", parent_thread_id: threadId, agent_nickname: "Hubble", agent_path: "/root/correctness_review" },
      }),
      JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message: "定位 popover 定位链路" } }),
    ].join("\n"), "utf8");

    const app = await createEnforceServerApp({
      config: createConfig({ codexHome }),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const threads = detail.json<{ subagentThreads: Array<{ nickname?: string; agentPath?: string; messages: Array<{ text: string }> }> }>().subagentThreads;

      expect(threads).toHaveLength(1);
      expect(threads[0]).toMatchObject({ nickname: "Hubble", agentPath: "/root/correctness_review" });
      expect(threads[0]!.messages[0]!.text).toBe("定位 popover 定位链路");

      const otherDetail = await app.inject({ method: "GET", url: `/api/tasks/${otherTask.id}` });
      expect(otherDetail.statusCode).toBe(200);
      expect(otherDetail.json<{ subagentThreads: unknown[] }>().subagentThreads).toEqual([]);
    } finally {
      await app.close();
    }
  });

  /**
   * enforce 下会话历史随凭证目录走：全局 CODEX_HOME 里可能是别的凭证跑出来的线程，
   * 读到它就是跨凭证泄露。
   */
  it("reads subagent threads from the task's own credential directory under enforce", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: {
        object_kind: "merge_request",
        providerResolved: { actual: "default", credentialId: "credx", ownerUsername: "alice", label: "A", source: "project" },
      },
    });
    const threadId = "019f6a3a-65ba-7413-aaee-1d96581782ac";
    await store.addLog(task.id, "stdout", `${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`);
    await store.addLog(task.id, "stdout", `${JSON.stringify({
      type: "item.completed",
      item: { id: "item_15", type: "collab_tool_call", tool: "wait", sender_thread_id: threadId, receiver_thread_ids: [], prompt: null, agents_states: {}, status: "completed" },
    })}\n`);

    const spawnedAt = new Date(Date.parse(task.createdAt) + 1_000);
    const stamp = spawnedAt.toISOString();
    const dayParts = [
      String(spawnedAt.getUTCFullYear()),
      String(spawnedAt.getUTCMonth() + 1).padStart(2, "0"),
      String(spawnedAt.getUTCDate()).padStart(2, "0"),
    ];
    const writeChild = async (home: string, message: string) => {
      const sessions = path.join(home, "sessions", ...dayParts);
      await mkdir(sessions, { recursive: true });
      await writeFile(path.join(sessions, "rollout-child.jsonl"), [
        JSON.stringify({
          timestamp: stamp,
          type: "session_meta",
          payload: { id: "child-a", parent_thread_id: threadId, agent_nickname: "Hubble", agent_path: "/root/review" },
        }),
        JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message } }),
      ].join("\n"), "utf8");
    };

    const codexHome = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "credentials-"));
    await writeChild(codexHome, "全局目录里的别人历史");
    await writeChild(path.join(credentialsRoot, "credx"), "本凭证目录里的历史");

    const config = createConfig({
      codexHome,
      credentialsRoot,
      credentialsRootHost: credentialsRoot,
    } as Partial<AppConfig>);
    const launchGate = {
      preflight: async () => ({ admit: true as const, payload: {} }),
      resolvePreferredAgent: async () => undefined,
    };
    const app = await createEnforceServerApp({
      config,
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
      launchGate,
    });

    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const threads = detail.json<{ subagentThreads: Array<{ messages: Array<{ text: string }> }> }>().subagentThreads;
      expect(threads).toHaveLength(1);
      expect(threads[0]!.messages[0]!.text).toBe("本凭证目录里的历史");
    } finally {
      await app.close();
    }

    // 凭证目录被删（P2-7）后返回空，而不是回落到全局目录。
    await rm(path.join(credentialsRoot, "credx"), { recursive: true, force: true });
    const afterDelete = await createEnforceServerApp({
      config,
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
      launchGate,
    });
    // 重建目录可能与运行时 `storageDir ?? id` 的回退不一致，也可能是凭证已被删。两者
    // 都读空，只有这条日志能让运维分辨，所以它是被断言的行为而不是顺手加的噪音。
    // pino 在创建 child 时就把各级别方法绑好了，所以只能在请求进来之后换掉
    // request.log.debug 本身。
    const debugMessages: string[] = [];
    afterDelete.addHook("onRequest", (request, _reply, done) => {
      request.log.debug = ((_obj: unknown, message?: string) => {
        if (message) debugMessages.push(message);
      }) as typeof request.log.debug;
      done();
    });
    try {
      const detail = await afterDelete.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      expect(detail.statusCode).toBe(200);
      expect(detail.json<{ subagentThreads: unknown[] }>().subagentThreads).toEqual([]);
      expect(debugMessages).toContain("codex subagent history dir missing (rebuilt from credentialId)");
    } finally {
      await afterDelete.close();
    }
  });

  it("reads scoped subagent history for a retained MR container", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: {
        object_kind: "merge_request",
        providerResolved: { actual: "default", credentialId: "credx", ownerUsername: "alice", label: "A", source: "project" },
      },
    });
    await store.updateTask(task.id, { containerId: "ci-agent-mr-123-45" });
    const threadId = "019f6a3a-65ba-7413-aaee-1d96581782ad";
    await store.addLog(task.id, "stdout", `${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`);
    await store.addLog(task.id, "stdout", `${JSON.stringify({
      type: "item.completed",
      item: { id: "item_15", type: "collab_tool_call", tool: "wait", sender_thread_id: threadId, receiver_thread_ids: [], prompt: null, agents_states: {}, status: "completed" },
    })}\n`);

    const spawnedAt = new Date(Date.parse(task.createdAt) + 1_000);
    const stamp = spawnedAt.toISOString();
    const dayParts = [
      String(spawnedAt.getUTCFullYear()),
      String(spawnedAt.getUTCMonth() + 1).padStart(2, "0"),
      String(spawnedAt.getUTCDate()).padStart(2, "0"),
    ];
    const codexHome = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "credentials-"));
    for (const [home, message] of [[codexHome, "legacy history"], [path.join(credentialsRoot, "credx"), "scoped history"]] as const) {
      const sessions = path.join(home, "sessions", ...dayParts);
      await mkdir(sessions, { recursive: true });
      await writeFile(path.join(sessions, "rollout-child.jsonl"), [
        JSON.stringify({
          timestamp: stamp,
          type: "session_meta",
          payload: { id: "child-b", parent_thread_id: threadId, agent_nickname: "Hubble", agent_path: "/root/review" },
        }),
        JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message } }),
      ].join("\n"), "utf8");
    }

    const app = await createEnforceServerApp({
      config: createConfig({
        codexHome,
        credentialsRoot,
        credentialsRootHost: credentialsRoot,
      } as Partial<AppConfig>),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
      launchGate: {
        preflight: async () => ({ admit: true as const, payload: {} }),
        resolvePreferredAgent: async () => undefined,
      },
    });
    try {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      const threads = detail.json<{ subagentThreads: Array<{ messages: Array<{ text: string }> }> }>().subagentThreads;
      expect(threads).toHaveLength(1);
      expect(threads[0]!.messages[0]!.text).toBe("scoped history");
    } finally {
      await app.close();
    }
  });
});

/**
 * #82 P2-5. Both log-serving endpoints redact on the way out. The read side
 * holds the deployment's own secrets plus the shape fallback — it deliberately
 * reads no credential file, since a polled endpoint must not do file IO.
 */
describe("task log API redaction", () => {
  const JWT = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(30)}.${"b".repeat(30)}`;

  async function seedTask(store: InMemoryStore, messages: string[]): Promise<string> {
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    for (const message of messages) {
      await store.addLog(task.id, "stderr", message);
    }
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: "2026-06-16T00:00:00.000Z" });
    return task.id;
  }

  it.each(["/api/tasks/:id", "/api/tasks/:id/logs", "/api/tasks/:id/watch"])("redacts %s", async (route) => {
    const store = new InMemoryStore();
    const taskId = await seedTask(store, [
      "clone https://oauth2:glpat-bot-token-value-1@gitlab.example/x.git",
      `proxy key proxy-token-value-abcdef`,
      `bearer ${JWT}`,
    ]);
    const app = await createEnforceServerApp({
      // Both long enough to clear MIN_SECRET_LENGTH; the shared default
      // "token" is below it and would silently never be redacted.
      config: createConfig({
        gitlabToken: "glpat-bot-token-value-1",
        providerProxyToken: "proxy-token-value-abcdef",
      }),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const url = route.replace(":id", taskId);
      const body = (await app.inject({ method: "GET", url })).body;
      expect(body).not.toContain("glpat-bot-token-value-1");
      expect(body).not.toContain("proxy-token-value-abcdef");
      // Shape fallback: nothing in the config could have matched this one.
      expect(body).not.toContain(JWT);
      expect(body).toContain("[REDACTED]");
    } finally {
      await app.close();
    }
  });

  it("leaves ordinary output alone when the pattern fallback is switched off", async () => {
    const store = new InMemoryStore();
    const taskId = await seedTask(store, [`bearer ${JWT}`]);
    const app = await createEnforceServerApp({
      config: createConfig({ secretPatternRedactionEnabled: false }),
      store,
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      expect((await app.inject({ method: "GET", url: `/api/tasks/${taskId}/logs` })).body).toContain(JWT);
    } finally {
      await app.close();
    }
  });
});

function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    retention: {
      workspaceTtlDays: 30,
      terminalTaskTtlDays: 30,
      closedLifecycleTtlDays: 30,
      closedSessionTtlDays: 7,
      maxLogsPerTask: 1000,
      promptTextTtlDays: 7,
      sweepIntervalMs: 21_600_000,
      browserArtifactTtlDays: 30,
      browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 5,
      workspaceDeletePauseMs: 5_000,
    },
    ...overrides,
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
