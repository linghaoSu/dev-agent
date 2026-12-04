import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import * as grpc from "@grpc/grpc-js";
import { describe, expect, it } from "vitest";
import { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { prepareAxExecution, recoverAxExecution, startAxExecution } from "../packages/runner/src/ax/execution.ts";

const image = process.env.AX_RESTART_TEST_IMAGE;
const integration = image ? describe : describe.skip;
const execFileAsync = promisify(execFile);

// Opt-in destructive lifecycle checks own exactly one random container/volume.
// A fresh real Guest uses the retained volume; this is not a Substrate snapshot.
integration("AX execution receipts across a real Guest replacement", () => {
  it("recovers completed files and refuses to replay an interrupted execution after losing the process registry", async () => {
    const name = `ci-agent-ax-restart-${randomUUID()}`;
    const volume = `${name}-workspace`;
    const task = { name: "smoke", atespace: "ci-agent" };
    let guest: AxGuestClient | undefined;
    const docker = (args: string[]) => execFileAsync("docker", args, { timeout: 20_000 });
    const read = async (filename: string) => {
      const chunks: Buffer[] = [];
      for await (const bytes of guest!.readFile(task, filename)) chunks.push(bytes);
      return Buffer.concat(chunks).toString("utf8");
    };
    const boot = async () => {
      await docker(["run", "-d", "--pull", "never", "--platform", "linux/amd64", "--name", name,
        "-p", "127.0.0.1:0:80", "--mount", `type=volume,source=${volume},target=/workspace`,
        "-e", `AX_TASK_YAML=${JSON.stringify({ metadata: task, spec: { debug: true } })}`, image!]);
      const { stdout } = await docker(["port", name, "80/tcp"]);
      const address = stdout.trim();
      await expect.poll(async () => {
        try { return (await fetch(`http://${address}/readyz`)).status; } catch { return 0; }
      }, { timeout: 15_000, interval: 100 }).toBe(200);
      guest = new AxGuestClient({ address, insecure: true, rpcTimeoutMs: 5000 });
    };
    try {
      await docker(["volume", "create", volume]);
      await boot();
      const completed = await prepareAxExecution(guest!, task, { executionId: "completed", workspace: "/workspace", cwd: "/workspace",
        command: ["node", "-e", "const fs=require('node:fs');fs.appendFileSync('/workspace/completed-effects','once\\n');process.stdout.write('完成✓\\n');process.stderr.write('诊断\\n');process.exitCode=7;"] });
      const done = await startAxExecution(guest!, completed, 10_000);
      expect((await guest!.followProcess(task, done.processId, { timeoutMs: 10_000 })).process.exitCode).toBe(7);
      expect((await recoverAxExecution(guest!, completed))?.exitCode).toBe(7);
      const pending = await prepareAxExecution(guest!, task, { executionId: "pending", workspace: "/workspace", cwd: "/workspace",
        command: ["node", "-e", "const fs=require('node:fs');fs.appendFileSync('/workspace/pending-effects','once\\n');console.log('pending-ready');setInterval(()=>{},1000);"] });
      const running = await startAxExecution(guest!, pending, 60_000);
      await expect.poll(async () => {
        try { return await read("/workspace/pending-effects"); } catch (error) {
          if ((error as { code?: number }).code === grpc.status.NOT_FOUND) return "";
          throw error;
        }
      }, { timeout: 10_000, interval: 100 }).toBe("once\n");
      expect((await guest!.getProcess(task, running.processId)).state).toBe("PROCESS_STATE_RUNNING");

      // Force-kill instead of SIGTERM: no wrapper exit receipt can be flushed.
      guest!.close();
      await docker(["rm", "-f", name]);
      await boot();
      for (const processId of [done.processId, running.processId]) {
        await expect(guest!.getProcess(task, processId)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
      }
      const output: Record<string, string> = { stdout: "", stderr: "" };
      const recovered = await recoverAxExecution(guest!, completed, {
        offsets: { stdout: Buffer.byteLength("完成"), stderr: 0 },
        onOutput: (stream, bytes) => { output[stream] += bytes.toString(); },
      });
      expect(recovered).toEqual({ exitCode: 7, offsets: { stdout: Buffer.byteLength("完成✓\n"), stderr: Buffer.byteLength("诊断\n") } });
      expect(output).toEqual({ stdout: "✓\n", stderr: "诊断\n" });
      const repeat = await startAxExecution(guest!, completed, 10_000);
      expect((await guest!.followProcess(task, repeat.processId, { timeoutMs: 10_000 })).process.exitCode).toBe(7);
      expect(await read("/workspace/completed-effects")).toBe("once\n");

      expect(await recoverAxExecution(guest!, pending)).toBeUndefined();
      const refused = await startAxExecution(guest!, pending, 10_000);
      let stderr = "";
      expect((await guest!.followProcess(task, refused.processId, { timeoutMs: 10_000,
        onOutput: (stream, bytes) => { if (stream === "stderr") stderr += bytes.toString(); } })).process.exitCode).toBe(75);
      expect(stderr).toContain("AX execution already started; inspect durable state before retrying");
      expect(await read("/workspace/pending-effects")).toBe("once\n");
      expect(await recoverAxExecution(guest!, pending)).toBeUndefined();
    } finally {
      guest?.close();
      await docker(["rm", "-f", name]).catch(() => {});
      // The fresh Guest is removed first so the private test volume is releasable.
      await docker(["volume", "rm", volume]);
    }
  }, 90_000);
});
