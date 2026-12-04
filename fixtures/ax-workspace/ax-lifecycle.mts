import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { status } from "@grpc/grpc-js";

import {
  planAxExecution, recoverAxExecution, startAxExecution, uploadAxExecution, type AxExecution,
} from "../../packages/runner/src/ax/execution.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";

const deadline = () => AbortSignal.timeout(10_000);
const files = {
  async writeFile(_task: AxExecution["task"], path: string, bytes: Buffer | string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { mode: 0o600 });
  },
  async *readFile(_task: AxExecution["task"], path: string) {
    try {
      yield await readFile(path);
    } catch (error) {
      // The fixture maps local files to the Guest port's status contract.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw Object.assign(new Error("Fixture result not found"), { code: status.NOT_FOUND });
    }
  },
};

/** The disposable gVisor Actor uses the production launch and receipt format.
 * Its local process and file adapter does not represent a Guest Router RPC. */
export async function launchAxLifecycle(root: string, workspace: string, head: string) {
  const upload = planAxExecution({ atespace: "fixture", name: "fixed-revision" }, {
    executionId: "fixed-revision-lifecycle", workspace: root, cwd: workspace,
    command: [process.execPath, "/fixture/lifecycle-process.mjs"],
  });
  await uploadAxExecution(files, upload);
  const local: { bridge?: ChildProcessByStdio<null, Readable, Readable> } = {};
  const adapter: Pick<AxGuestClient, "startProcess"> = {
    async startProcess(_task, request) {
      const [file, ...args] = request.command;
      const bridge = spawn(file!, args, { cwd: request.cwd, stdio: ["ignore", "pipe", "pipe"] });
      local.bridge = bridge;
      await once(bridge, "spawn", { signal: deadline() });
      return { processId: String(bridge.pid), state: "PROCESS_STATE_RUNNING", exitCode: 0 };
    },
  };
  await startAxExecution(adapter, upload.execution, 30_000);
  const bridge = local.bridge;
  assert(bridge);
  const exited = once(bridge, "close");
  void exited.catch(() => {});
  let output = "";
  let diagnostics = "";
  bridge.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-2_000); });
  try {
    const proof = await Promise.race([
      (async () => {
        for await (const chunk of bridge.stdout.iterator({ destroyOnReturn: false })) {
          output += chunk.toString();
          const receipt = /^LIFECYCLE_RUNNING ([^\r\n]+)\r?\n/m.exec(output);
          if (receipt) return JSON.parse(receipt[1]!) as { head: string; pid: number; content: string };
        }
        const [code, signal] = await exited;
        throw new Error(`AX execution bridge exited before its running receipt (code=${code}, signal=${signal}): ${diagnostics.trim()}`);
      })(),
      once(bridge, "close", { signal: deadline() }).catch(error => {
        throw new Error("AX running receipt not received", { cause: error });
      }).then(([code, signal]) => {
        throw new Error(`AX bridge exited before its running receipt (code=${code}, signal=${signal}): ${diagnostics.trim()}`);
      }),
    ]);
    assert.equal(proof.head, head);
    assert.equal(proof.content, "original\n");
    assert(Number.isSafeInteger(proof.pid) && proof.pid > 0 && proof.pid !== bridge.pid);
    const saved: AxExecution = JSON.parse(JSON.stringify(upload.execution));
    assert.equal(await recoverAxExecution(files, saved), undefined, "Running attempt must not have a confirmed result");
    return {
      proof,
      async stop() {
        assert(bridge.kill("SIGTERM"), "AX execution bridge must accept cancellation");
        const [code, signal] = await exited;
        assert.equal(code, 143);
        assert.equal(signal, null);
        assert.throws(() => process.kill(proof.pid, 0), { code: "ESRCH" });
        let recoveredOutput = "";
        const recovered = await recoverAxExecution(files, saved, {
          onOutput(source, bytes) { if (source === "stdout") recoveredOutput += bytes.toString(); },
        });
        assert(recovered);
        assert.equal(recovered.exitCode, 143);
        assert.equal(recoveredOutput, output);
        assert.equal(recovered.offsets.stdout, Buffer.byteLength(output));
        await recoverAxExecution(files, saved, {
          offsets: recovered.offsets,
          onOutput() { throw new Error("Recovery replayed already observed bytes"); },
        });
        await assert.rejects(recoverAxExecution(files, { ...saved, requestHash: "0".repeat(64) }), /Invalid AX execution result identity/);
        return { pid: proof.pid, exitCode: recovered.exitCode, requestHash: saved.requestHash,
          recoveredWithoutProcessId: true, outputBytes: recovered.offsets.stdout, removed: true };
      },
    };
  } catch (error) {
    bridge.kill("SIGTERM");
    throw error;
  }
}
