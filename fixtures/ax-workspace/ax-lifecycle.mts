import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { status } from "@grpc/grpc-js";

import {
  planAxExecution, recoverAxExecution, startAxExecution, uploadAxExecution, type AxExecution,
} from "../../packages/runner/src/ax/execution.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import {
  AX_PLATFORM_INPUT_DIRECTORY, axPlatformInputExecutionId, axPlatformInputFile, axPlatformInputWorkspacePath,
  type AxInstallInputsOperation,
} from "../../apps/server/src/runtime/ax/workspace/ax-agent-inputs.ts";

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

/** Use the real execution bridge and sealed result, with only Guest transport adapted locally inside gVisor. */
async function installAndRecoverProjectInput(root: string, executionId: string, operation: AxInstallInputsOperation) {
  execFileSync(process.execPath, ["/fixture/workspace.mjs", "initialize", root, executionId], { timeout: 10_000 });
  const upload = planAxExecution({ atespace: "fixture", name: "fixed-revision" }, {
    executionId, workspace: `${root}/state`, cwd: root,
    command: [process.execPath, "/fixture/workspace.mjs", "operate", root,
      `${root}/state/.ci-agent/executions/${executionId}/workspace.json`],
    prompt: JSON.stringify({ config: { gitlabUrl: "", gitlabToken: "", defaultBranch: "" }, operation }),
  });
  await uploadAxExecution(files, upload);
  let exited: Promise<unknown[]> | undefined;
  await assert.rejects(startAxExecution({
    async startProcess(_task, { command, cwd }) {
      const bridge = spawn(command[0]!, command.slice(1), { cwd, stdio: "ignore" });
      exited = once(bridge, "close", { signal: deadline() });
      await once(bridge, "spawn", { signal: deadline() });
      throw new Error("Fixture lost the Start reply");
    },
  }, upload.execution, 10_000), /Fixture lost the Start reply/);
  assert(exited);
  assert.deepEqual(await exited, [0, null]);
  const persisted: AxExecution = JSON.parse(JSON.stringify(upload.execution));
  const recovered = await recoverAxExecution(files, persisted);
  assert.equal(recovered?.exitCode, 0);
  await assert.rejects(recoverAxExecution(files, { ...persisted, requestHash: "0".repeat(64) }), /Invalid AX execution result identity/);
  const receipt = JSON.parse(await readFile(`${persisted.directory}/workspace.json`, "utf8"));
  assert.deepEqual(receipt, { version: 1, kind: "installInputs", value: null });
}

export async function checkProjectInputs(root: string, project: { workspacePath: string; headSha: string },
  git: (cwd: string, ...args: string[]) => string,
  run: (name: string, request: unknown, command: "operate") => { operation: { status: number | null; stderr: string }; receipt: string }) {
  const { workspacePath, headSha } = project;
  const preparation = "project-input";
  const config = { gitlabUrl: "", gitlabToken: "", defaultBranch: "" };
  const cases = [
    ["PROFILE_HARVEST", { version: 1, project: { id: 101, path: "synthetic/project" },
      window: { mergeRequests: [7] }, comments: [], rules: [], rejectedFindings: [], fixRewrites: [], repliesToClassify: [] }],
    ["PROFILE_CHANGE_NOTICE", { mergeRequest: { iid: 7, title: "API change", description: "Migration" },
      packageName: "fixture-api", goModule: null, changes: [] }],
  ] as const;
  for (const [trigger, input] of cases) {
    const taskId = `fixture-${trigger.toLowerCase()}`;
    const file = axPlatformInputFile(trigger)!;
    const scratch = axPlatformInputWorkspacePath(root, taskId);
    const body = `${JSON.stringify(input, null, 2)}\n`;
    const inputSha256 = createHash("sha256").update(body).digest("hex");
    const staging = `${root}/state/.ci-agent/input-staging/${inputSha256.slice(0, 32)}`;
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await writeFile(`${staging}/${file}`, body, { mode: 0o600 });
    const operation: AxInstallInputsOperation = {
      kind: "installInputs", workspacePath: scratch, staging, directory: AX_PLATFORM_INPUT_DIRECTORY,
      files: [file], remove: [], platform: { taskId, trigger, preparation, inputSha256 },
    };
    for (const forbidden of [workspacePath, axPlatformInputWorkspacePath(root, "another-task")]) {
      const rejected = run(`reject-${taskId}-${forbidden === workspacePath ? "checkout" : "other"}`,
        { config, operation: { ...operation, workspacePath: forbidden } }, "operate");
      assert.equal(rejected.operation.status, 1);
      assert.match(rejected.operation.stderr, /Invalid AX project platform input installation/);
      await assert.rejects(lstat(rejected.receipt), { code: "ENOENT" });
    }
    const executionId = axPlatformInputExecutionId(taskId, trigger, preparation, inputSha256);
    await installAndRecoverProjectInput(root, executionId, operation);
    assert.equal(await readFile(`${scratch}/inputs/${file}`, "utf8"), body);
    await assert.rejects(lstat(staging), { code: "ENOENT" });
  }
  assert.equal(git(workspacePath, "rev-parse", "HEAD"), headSha);
  assert.equal(git(workspacePath, "status", "--porcelain"), "");
  assert.equal(git(workspacePath, "remote"), "");
  assert.equal(await readFile(`${workspacePath}/tracked.txt`, "utf8"), "original\n");
  return { pinnedHead: headSha, recoveredInstalls: cases.length, crossScopeRejected: true };
}
