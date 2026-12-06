import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCodexSubagentThreads } from "../apps/server/src/agents/codex/subagent-history.ts";

const PARENT = "019f6a3a-65ba-7413-aaee-1d96581782ac";

async function writeRollout(root: string, name: string, lines: unknown[], day = "2026/07/16"): Promise<void> {
  const dir = path.join(root, "sessions", ...day.split("/"));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), lines.map((line) => JSON.stringify(line)).join("\n"), "utf8");
}

function childMeta(threadId: string, nickname: string, agentPath: string) {
  return {
    timestamp: "2026-07-16T10:41:40.589Z",
    type: "session_meta",
    payload: {
      id: threadId,
      parent_thread_id: PARENT,
      thread_source: "subagent",
      source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: agentPath, agent_nickname: nickname } } },
    },
  };
}

describe("codex subagent history", () => {
  /**
   * The whole point of this module: `codex exec --json` projects only the root
   * thread, so a delegation reaches the transcript as an empty `wait` with no
   * receiver, no prompt and no states. The child's own rollout file is the
   * only record of what it actually did.
   */
  it("recovers a spawned child thread's identity and work from its rollout", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, `rollout-2026-07-16T18-41-40-child-a.jsonl`, [
      childMeta("child-a", "Hubble", "/root/correctness_review"),
      { timestamp: "2026-07-16T10:42:00.000Z", type: "event_msg", payload: { type: "agent_message", message: "定位 popover 定位链路" } },
      { timestamp: "2026-07-16T10:42:10.000Z", type: "event_msg", payload: { type: "agent_reasoning", text: "**Checking CSS**" } },
      { timestamp: "2026-07-16T10:42:20.000Z", type: "event_msg", payload: { type: "patch_apply_end", stdout: "Success. Updated:\nM src/app.ts" } },
      // Bookkeeping noise that must not reach the transcript.
      { timestamp: "2026-07-16T10:42:30.000Z", type: "event_msg", payload: { type: "token_count", total: 42 } },
      { timestamp: "2026-07-16T10:48:14.423Z", type: "event_msg", payload: { type: "task_complete" } },
    ]);

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT });

    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({
      threadId: "child-a",
      parentThreadId: PARENT,
      nickname: "Hubble",
      agentPath: "/root/correctness_review",
      completedAt: "2026-07-16T10:48:14.423Z",
    });
    expect(threads[0]!.messages.map((m) => m.kind)).toEqual(["message", "reasoning", "file_change"]);
    expect(threads[0]!.messages[0]!.text).toBe("定位 popover 定位链路");
  });

  /**
   * Newer threads (`history_mode: "paginated"`) narrate a turn through one
   * `item_completed` event per item instead of the discrete `agent_message` /
   * `exec_command_begin` / `patch_apply_end` events, with a PascalCase
   * `item.type` and a different field layout. Reading only the older dialect
   * left those threads listed in the console with zero messages under each —
   * the delegated agents were named, and nothing they did was shown.
   */
  it("reads the paginated dialect, where every item arrives as item_completed", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-paginated.jsonl", [
      childMeta("child-p", "Descartes", "/root"),
      {
        timestamp: "2026-07-16T10:42:00.000Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "AgentMessage", content: [{ type: "Text", text: "先做字符级重复统计" }] },
        },
      },
      {
        timestamp: "2026-07-16T10:42:05.000Z",
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Reasoning", summary_text: ["**Checking CSS**"], raw_content: [] } },
      },
      // An empty reasoning summary is the common case and carries nothing to show.
      {
        timestamp: "2026-07-16T10:42:06.000Z",
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Reasoning", summary_text: [], raw_content: [] } },
      },
      {
        timestamp: "2026-07-16T10:42:10.000Z",
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", "pwd && ls"] } },
      },
      {
        timestamp: "2026-07-16T10:42:20.000Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          // The file bodies are the bulk of this item and are not worth shipping.
          item: { type: "FileChange", changes: { "src/app.ts": { type: "add", content: "x".repeat(5000) } } },
        },
      },
      // Delegation bookkeeping, not work the child did.
      {
        timestamp: "2026-07-16T10:42:25.000Z",
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "SubAgentActivity", kind: "interacted" } },
      },
    ]);

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT });

    expect(threads[0]!.messages).toEqual([
      { kind: "message", text: "先做字符级重复统计", timestamp: "2026-07-16T10:42:00.000Z" },
      { kind: "reasoning", text: "**Checking CSS**", timestamp: "2026-07-16T10:42:05.000Z" },
      { kind: "command", text: "/bin/zsh -lc pwd && ls", timestamp: "2026-07-16T10:42:10.000Z" },
      { kind: "file_change", text: "add: src/app.ts", timestamp: "2026-07-16T10:42:20.000Z" },
    ]);
  });

  /**
   * A delegate can itself delegate. The grandchild's rollout names its parent
   * as the CHILD, never the root, so a scan that matched only the root thread
   * id dropped everything below the first level — a task whose child mainly
   * re-delegates would render almost empty.
   */
  it("follows nested delegation down to grandchildren", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-child-b.jsonl", [
      { ...childMeta("child-b", "Boole", "/root/b"), timestamp: "2026-07-16T10:41:00.000Z" },
    ]);
    await writeRollout(home, "rollout-grandchild.jsonl", [
      {
        timestamp: "2026-07-16T10:42:00.000Z",
        type: "session_meta",
        payload: {
          id: "grandchild-c",
          parent_thread_id: "child-b",
          source: { subagent: { thread_spawn: { parent_thread_id: "child-b", agent_nickname: "Cicero" } } },
        },
      },
      { timestamp: "2026-07-16T10:42:30.000Z", type: "event_msg", payload: { type: "agent_message", message: "深层委派的结论" } },
    ]);

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT });

    expect(threads.map((thread) => [thread.nickname, thread.depth])).toEqual([["Boole", 1], ["Cicero", 2]]);
    expect(threads[1]!.messages[0]!.text).toBe("深层委派的结论");
  });

  it("stops descending at maxDepth", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-child-b.jsonl", [
      { ...childMeta("child-b", "Boole", "/root/b"), timestamp: "2026-07-16T10:41:00.000Z" },
    ]);
    await writeRollout(home, "rollout-grandchild.jsonl", [
      {
        timestamp: "2026-07-16T10:42:00.000Z",
        type: "session_meta",
        payload: { id: "grandchild-c", parent_thread_id: "child-b", agent_nickname: "Cicero" },
      },
    ]);

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT, maxDepth: 1 });

    expect(threads.map((thread) => thread.nickname)).toEqual(["Boole"]);
  });

  it("returns only the children of the requested parent, oldest first", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-child-b.jsonl", [
      { ...childMeta("child-b", "Boole", "/root/b"), timestamp: "2026-07-16T10:43:00.000Z" },
    ]);
    await writeRollout(home, "rollout-child-a.jsonl", [
      { ...childMeta("child-a", "Cicero", "/root/a"), timestamp: "2026-07-16T10:41:00.000Z" },
    ]);
    // A child of a DIFFERENT run must not leak into this task's transcript —
    // the sessions tree holds every thread the host has ever executed.
    await writeRollout(home, "rollout-other.jsonl", [
      { type: "session_meta", payload: { id: "other", parent_thread_id: "someone-else" } },
    ]);

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT });

    expect(threads.map((thread) => thread.nickname)).toEqual(["Cicero", "Boole"]);
  });


  /**
   * A resumed Codex session keeps its ROOT thread id across runs, so the id
   * alone cannot separate one task's children from another's. Without a time
   * window an old task's page would list children spawned by a later run —
   * including replies produced in an interactive session whose content its
   * viewer may not be entitled to see.
   */
  it("does not leak children of another run that shares the same thread id", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-first-run.jsonl", [
      { ...childMeta("child-early", "Cicero", "/root/a"), timestamp: "2026-07-16T10:00:00.000Z" },
    ], "2026/07/16");
    await writeRollout(home, "rollout-second-run.jsonl", [
      { ...childMeta("child-later", "Boole", "/root/b"), timestamp: "2026-07-20T10:00:00.000Z" },
    ], "2026/07/20");

    const firstTask = await readCodexSubagentThreads({
      codexHome: home,
      parentThreadId: PARENT,
      startedAt: "2026-07-16T09:55:00.000Z",
      completedAt: "2026-07-16T10:30:00.000Z",
    });
    const secondTask = await readCodexSubagentThreads({
      codexHome: home,
      parentThreadId: PARENT,
      startedAt: "2026-07-20T09:55:00.000Z",
      completedAt: "2026-07-20T10:30:00.000Z",
    });

    expect(firstTask.map((thread) => thread.nickname)).toEqual(["Cicero"]);
    expect(secondTask.map((thread) => thread.nickname)).toEqual(["Boole"]);
  });

  /**
   * A still-running task has no end yet, so the window stays open-ended
   * forward — otherwise its children would be filtered out while it works,
   * which is exactly when an operator is watching.
   */
  it("keeps the window open-ended for a task that has not finished", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-child.jsonl", [
      { ...childMeta("child-a", "Hubble", "/root/a"), timestamp: "2026-07-16T10:05:00.000Z" },
    ]);

    const threads = await readCodexSubagentThreads({
      codexHome: home,
      parentThreadId: PARENT,
      startedAt: "2026-07-16T10:00:00.000Z",
    });

    expect(threads.map((thread) => thread.nickname)).toEqual(["Hubble"]);
  });

  /**
   * Subagent detail is an enrichment on top of the transcript. If CODEX_HOME
   * is unset, missing, or holds nothing readable, the task page must still
   * render — never fail the whole request over it.
   */
  it("degrades to an empty list rather than throwing", async () => {
    await expect(readCodexSubagentThreads({ parentThreadId: PARENT })).resolves.toEqual([]);
    await expect(readCodexSubagentThreads({ codexHome: "/nope/missing", parentThreadId: PARENT })).resolves.toEqual([]);
    // An empty parent id would otherwise match every id-less rollout on disk.
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    await writeRollout(home, "rollout-x.jsonl", [{ type: "session_meta", payload: { id: "x" } }]);
    await expect(readCodexSubagentThreads({ codexHome: home, parentThreadId: "" })).resolves.toEqual([]);
  });


  /**
   * A real `session_meta` line embeds the agent's full base instructions and
   * runs past 16 KB. A fixed-size probe stopped mid-JSON, the parse failed
   * silently, and a session with three subagents reported none — a failure
   * mode that looks exactly like "this task had no subagents".
   */
  it("reads a session_meta line larger than one read chunk", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    const meta = childMeta("child-a", "Hubble", "/root/a") as Record<string, any>;
    meta.payload.base_instructions = "x".repeat(200_000);
    await writeRollout(home, "rollout-child.jsonl", [
      meta,
      { type: "event_msg", payload: { type: "agent_message", message: "found me" } },
    ]);

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT });

    expect(threads.map((thread) => thread.nickname)).toEqual(["Hubble"]);
    expect(threads[0]!.messages[0]!.text).toBe("found me");
  });

  it("skips malformed lines instead of losing the whole thread", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
    const dir = path.join(home, "sessions", "2026", "07", "16");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "rollout-child.jsonl"),
      [
        JSON.stringify(childMeta("child-a", "Hubble", "/root/a")),
        "{ this is not json",
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "survived" } }),
      ].join("\n"),
      "utf8",
    );

    const threads = await readCodexSubagentThreads({ codexHome: home, parentThreadId: PARENT });

    expect(threads[0]!.messages.map((message) => message.text)).toEqual(["survived"]);
  });
});
