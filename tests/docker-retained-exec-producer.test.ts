import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSecretRedactor } from "../packages/shared/src/secret-redaction.ts";
import {
  createRetainedExecReceipts, observeRetainedExecReceipt, type RetainedExecBinding,
} from "../apps/server/src/runtime/docker/retained-exec-receipt.ts";
import { DockerAgentRunner, RetainedDockerExecUnconfirmedError, type RetainedDockerEngine } from "../packages/runner/src/docker-runner.ts";

it.each(["complete", "original redactor", "lost create response", "binding refused", "binding failed", "interrupted", "wrong execution", "changed exit"] as const)(
  "writes only a complete, exactly inspected retained Docker receipt (%s)",
  async scenario => {
    const spool = await realpath(await mkdtemp(path.join(os.tmpdir(), "retained-exec-producer-")));
    try {
      const taskId = "producer-task";
      const containerId = "a".repeat(64);
      const imageId = `sha256:${"b".repeat(64)}`;
      const execId = "c".repeat(64);
      const secret = "synthetic-original-task-token";
      const sealed = scenario === "original redactor";
      const complete = sealed || scenario === "complete";
      const bindingFailed = scenario === "binding refused" || scenario === "binding failed";
      const beforeAttach = scenario === "lost create response" || bindingFailed;
      const stdout = sealed ? Buffer.from(`查 ${secret}`) : Buffer.from([0xe6, 0x9f, 0xa5]);
      const split = sealed ? Buffer.byteLength("查 synthetic-") : 1;
      const stderr = Buffer.from("diagnostic");
      const steps: string[] = [];
      let command: readonly string[] = [];
      let inspections = 0;
      let binding: RetainedExecBinding | undefined;
      const engine: RetainedDockerEngine = {
        async inspectContainer() { return { Id: containerId, Image: imageId, State: { Running: true } }; },
        createAttachedExec: vi.fn(async (_id: string, argv: readonly string[]) => {
          command = argv;
          if (scenario === "lost create response") throw new Error("Engine response was lost after creation");
          return execId;
        }),
        async inspectExec() {
          ++inspections;
          steps.push("inspect");
          return {
            ID: scenario === "wrong execution" && inspections === 2 ? "d".repeat(64) : execId,
            ContainerID: containerId, Running: false, ExitCode: scenario === "changed exit" && inspections === 3 ? 24 : 23,
            ProcessConfig: { entrypoint: command[0]!, arguments: command.slice(1) },
          };
        },
        runAttachedOutput: vi.fn(async (...[id, , emit]: Parameters<RetainedDockerEngine["runAttachedOutput"]>) => {
          expect(id).toBe(execId);
          steps.push("attach");
          emit("stdout", stdout.subarray(0, split));
          emit("stderr", stderr);
          if (scenario === "interrupted") throw new Error("Engine stream reset");
          emit("stdout", stdout.subarray(split));
          steps.push("eof");
        }),
      };
      const receipts = createRetainedExecReceipts(spool, engine, undefined, sealed ? 2 : 1);
      const observer = observeRetainedExecReceipt(receipts, async () => {
        steps.push("read binding");
        return binding;
      });
      if (sealed) {
        expect(observer.requiresOriginalRedactor).toBe(true);
        expect(observer({ taskId, execId, containerId, imageId, commandHash: "e".repeat(64) })).toBeUndefined();
      }
      const runner = new DockerAgentRunner(
        async () => JSON.stringify([{ Id: containerId, Image: imageId, State: { Status: "running" } }]),
        engine,
        observer,
      );
      const events = { onStdout: vi.fn(), onStderr: vi.fn() };
      const run = runner.executePromptInContainer({
        taskId, containerName: "retained-producer", agent: "codex", prompt: "synthetic input",
        runnerImage: "runner:test", projectPath: "demo/example", workspaceHostPath: "/var/fixture-work",
        bindEngineExec: true,
        ...(sealed ? { receiptRedactor: createSecretRedactor([secret]) } : {}),
        async beforeRetainedDispatch(identity) {
          steps.push("bind");
          if (scenario === "binding failed") throw new Error("The binding store is unavailable");
          if (!identity.engine || scenario === "binding refused") return false;
          binding = {
            taskId, originalOwner: "worker-one", containerId, imageId, execId: identity.engine.execId,
            commandHash: identity.engine.commandHash, workspacePath: "/var/fixture-work", headSha: "e".repeat(40),
          };
          return true;
        },
      }, events);

      if (complete) {
        await expect(run).resolves.toBe(23);
        expect(steps).toEqual(["inspect", "bind", "attach", "eof", "inspect", "read binding", "inspect"]);
      } else if (bindingFailed) {
        await expect(run).rejects.toThrow(scenario === "binding refused"
          ? "Retained Docker execution dispatch was not authorized" : "The binding store is unavailable");
      } else {
        await expect(run).rejects.toBeInstanceOf(RetainedDockerExecUnconfirmedError);
      }
      expect(engine.createAttachedExec).toHaveBeenCalledTimes(1);
      if (beforeAttach) {
        expect(engine.runAttachedOutput).not.toHaveBeenCalled();
        expect(binding).toBeUndefined();
        expect(events.onStdout).not.toHaveBeenCalled();
        return;
      }
      expect(engine.runAttachedOutput).toHaveBeenCalledTimes(1);
      expect(events.onStdout).toHaveBeenNthCalledWith(1, String(stdout.subarray(0, split)));
      expect(events.onStderr).toHaveBeenCalledTimes(1);
      expect(events.onStderr).toHaveBeenCalledWith(String(stderr));
      expect(binding).toBeDefined();
      const recovered = await receipts.read(binding!, async () => {});
      expect(recovered).toEqual(complete ? { stdout: sealed ? Buffer.from("查 [REDACTED]") : stdout, stderr, exitCode: 23 } : undefined);
      if (complete) {
        const differentVersion = createRetainedExecReceipts(spool, engine, undefined, sealed ? 1 : 2);
        await expect(differentVersion.read(binding!, async () => {})).rejects.toThrow("receipt binding changed");
      }
    } finally {
      await rm(spool, { recursive: true, force: true });
    }
  },
);
