import { spawn, execFile } from "node:child_process";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { sealAxHistoryArchive, openAxHistoryArchive } from "../apps/server/src/runtime/ax/session/history-archive.ts";
import { prepareAxSessionHistory } from "../apps/server/src/runtime/ax/session/history.ts";

// Opt-in, cached image only, no network or credentials. Compose/default tests
// never start a container for this proof.
const image = process.env.AX_CODEX_HISTORY_TEST_IMAGE;
const integration = image ? describe : describe.skip;
const exec = promisify(execFile);

integration("Codex CLI reads AX exported and promoted history", () => {
  it.each(["handoff", "archive"])("resumes the exact conversation through %s in a fresh HOME with no state database or auth", async mode => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "ax-codex-history-")));
    const name = `ci-agent-codex-history-${randomUUID().slice(0, 8)}`;
    let child: ReturnType<typeof spawn> | undefined;
    const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    try {
      const sourceCwd = path.join(root, "source"); await mkdir(sourceCwd, { mode: 0o700 });
      const directory = path.join(root, "execution"); await mkdir(directory, { mode: 0o700 });
      const sessionId = randomUUID(); const nonce = `synthetic-context-${randomUUID()}`;
      const stamp = "2026-10-02T00:00:00.000Z";
      const rows = [
        { timestamp: stamp, type: "session_meta", payload: { id: sessionId, timestamp: stamp, cwd: sourceCwd, originator: "codex_exec", cli_version: "0.159.2", source: "exec", model_provider: "openai" } },
        { timestamp: stamp, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: nonce }] } },
        { timestamp: stamp, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic retained context." }] } },
        { timestamp: stamp, type: "event_msg", payload: { type: "user_message", message: nonce, images: [], local_images: [], text_elements: [] } },
        { timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message: "Synthetic retained context.", phase: "final_answer" } },
      ];
      const rollout = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
      const relative = `.codex/sessions/2026/10/02/rollout-2026-10-02T00-00-00-${sessionId}.jsonl`;
      const code = `const fs=require('node:fs'),p=require('node:path');const f=p.join(process.env.HOME,${JSON.stringify(relative)});fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,${JSON.stringify(rollout)});`;
      const raw = JSON.stringify({ version: 1, executionId: "business-agent", cwd: sourceCwd, command: [process.execPath, "-e", code],
        env: { HOME: path.join(directory, "private"), CODEX_HOME: path.join(directory, "private/.codex"), CI_AGENT_RUNNER_AGENT: "codex" }, files: [] });
      const requestPath = path.join(directory, "request.json"); await writeFile(requestPath, raw, { mode: 0o600 });
      const requestHash = createHash("sha256").update(raw).digest("hex");
      await exec(process.execPath, [path.resolve("docker/ax-execute.mjs"), requestPath, directory, requestHash]);
      const source: Task = { id: "business", agent: "codex", trigger: "SLASH_REVIEW", status: "COMPLETED", dedupeKey: "proof", createdAt: stamp,
        project: { id: 1, pathWithNamespace: "synthetic/history" }, issue: { iid: 1 }, headSha: "b".repeat(40), workspacePath: sourceCwd,
        triggerActor: { gitlabUserId: 7, username: "synthetic" }, payload: { providerResolved: { actual: "default", credentialId: "proof-credential" } },
        runnerExecution: { backend: "ax", phase: "exited", revision: 3, exitCode: 0, offsets: { stdout: 0, stderr: 0 },
          execution: { executionId: "business-agent", requestHash, requestPath, directory, task: { name: "proof-business", atespace: "synthetic" } } } };
      const guest = { readFile: async function* (_ref: unknown, filename: string) { yield await readFile(filename); } } as unknown as AxGuestClient;
      const targetCwd = mode === "archive" ? "/workspace/.ci-agent-runtime/repositories/history-restored" : "/workspace/history-proof/target";
      const promotedCwd = mode === "archive" ? "/workspace/.ci-agent-runtime/repositories/history-source" : targetCwd;
      const promoted = await prepareAxSessionHistory({ task: source, store: { getTask: vi.fn(async () => structuredClone(source)), getMergeRequestLifecycle: vi.fn() },
        guest, gitlabUserId: 7, sessionId: "target-session", workspace: promotedCwd, headSha: source.headSha!, provider: "default", credentialId: "proof-credential", currentSecrets: [] });
      expect(promoted.status).toBe("resumed"); if (promoted.status !== "resumed") throw new Error("History was not promoted");
      let history = promoted;
      if (mode === "archive") {
        const key = randomBytes(32);
        const binding = { version: 1 as const, taskId: source.id, gitlabUserId: 7, credentialId: "proof-credential", provider: "default" as const,
          projectId: source.project.id, issueIid: source.issue?.iid, headSha: source.headSha, workspaceHeadSha: source.headSha,
          sourceSessionId: "target-session", workspace: promotedCwd, execution: source.runnerExecution!.execution };
        const saved = sealAxHistoryArchive(binding, promoted, key);
        expect(saved.encryptedHistory).not.toContain(nonce);
        const restored = openAxHistoryArchive(JSON.parse(JSON.stringify(binding)), saved,
          { key, secrets: [], workspace: targetCwd, sessionId: "reopened-session" });
        if (restored.status !== "resumed") throw new Error("Archive did not restore history");
        history = restored;
        expect(JSON.parse(history.files[0]!.content.toString().split("\n")[0]!).payload.ciAgent.agentSessionId).toBe("reopened-session");
      }
      const targetHome = path.join(root, "target-home"); await mkdir(targetHome, { mode: 0o700 });
      for (const file of history.files) {
        const destination = path.join(targetHome, file.path); await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, file.content, { mode: 0o600 });
      }
      await mkdir(path.join(root, "target"), { mode: 0o700 });
      await expect(readFile(path.join(targetHome, ".codex/auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(path.join(targetHome, ".codex/state_5.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
      child = spawn("rtk", ["proxy", "docker", "run", "--rm", "--pull", "never", "--network", "none", "--name", name,
        "--label", "ci-agent.test=codex-history", "-i", "--entrypoint", "codex", "-e", "HOME=/workspace/history-proof/target-home",
        "-e", "CODEX_HOME=/workspace/history-proof/target-home/.codex", "-v", `${root}:/workspace/history-proof`, ...(mode === "archive" ? ["-v", `${root}/target:${targetCwd}`] : []), "-w", targetCwd,
        image!, "app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
      // All content is synthetic. Bound stdout and do not echo raw protocol or
      // stderr in test errors; no global developer HOME is mounted.
      const decoder = new StringDecoder("utf8"); let buffer = ""; let received = 0;
      const fail = () => { for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(new Error("Isolated Codex app server stopped or exceeded protocol bounds")); } waiting.clear(); };
      child.stdout!.on("data", chunk => {
        received += chunk.length; if (received > 4 * 1024 * 1024) { fail(); child!.kill(); return; }
        buffer += decoder.write(chunk);
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          let value: any; try { value = JSON.parse(line); } catch { fail(); continue; }
          const pending = waiting.get(value.id); if (!pending) continue;
          clearTimeout(pending.timer); waiting.delete(value.id); pending.resolve(value);
        }
      });
      child.stderr!.on("data", () => {}); child.on("error", fail); child.on("close", fail);
      child.stdin!.on("error", fail);
      const rpc = (id: number, method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`Isolated Codex ${method} timed out`)); }, 25_000);
        waiting.set(id, { resolve, reject, timer }); child!.stdin!.write(JSON.stringify({ id, method, params }) + "\n");
      });
      expect((await rpc(1, "initialize", { clientInfo: { name: "ci-agent-history-proof", version: "1.0" }, capabilities: { experimentalApi: true } })).error).toBeUndefined();
      child.stdin!.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
      const read = await rpc(2, "thread/read", { threadId: sessionId, includeTurns: true });
      expect(read.error).toBeUndefined(); expect(read.result.thread.id).toBe(sessionId); expect(JSON.stringify(read.result)).toContain(nonce);
      expect((await rpc(3, "thread/read", { threadId: randomUUID(), includeTurns: true })).error).toBeDefined();
      const resumed = await rpc(4, "thread/resume", { threadId: sessionId, cwd: targetCwd, approvalPolicy: "never", sandbox: "read-only" });
      expect(resumed.error).toBeUndefined(); expect(resumed.result.thread.id).toBe(sessionId);
      expect(resumed.result.thread.cwd).toBe(targetCwd); expect(JSON.stringify(resumed.result)).toContain(nonce);
    } finally {
      for (const pending of waiting.values()) clearTimeout(pending.timer); waiting.clear();
      child?.kill("SIGTERM");
      try {
        await exec("rtk", ["proxy", "docker", "rm", "-f", name]).catch(() => {});
        if (child && child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => {
          const timer = setTimeout(() => { child!.kill("SIGKILL"); resolve(); }, 3000);
          child!.once("close", () => { clearTimeout(timer); resolve(); });
        });
        const { stdout } = await exec("rtk", ["proxy", "docker", "ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.ID}}"]);
        expect(stdout.trim()).toBe("");
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }, 120_000);
});
