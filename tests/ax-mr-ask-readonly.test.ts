import { expect, it, vi } from "vitest";

import { axMrAskEvidencePrompt, createAxMrAskWorkspace } from "../apps/server/src/ax-mr-ask-readonly.ts";
import { prepareAxCodexEvidenceExecution } from "../packages/runner/src/ax/execution.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";

const task = { name: "ci-agent-ask-only", atespace: "fixture" };

it("initializes only an empty task workspace, without Git credentials or a checkout", async () => {
  const startProcess = vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
    processId: "prepare", state: "PROCESS_STATE_RUNNING", exitCode: 0,
  });
  const followProcess = vi.fn<AxGuestClient["followProcess"]>().mockResolvedValue({
    process: { processId: "prepare", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
  });
  const guest = { startProcess, followProcess };
  const workspace = await createAxMrAskWorkspace({ taskId: "specific-question", taskRef: task, guest });
  expect(workspace).toMatch(/^\/workspace\/\.ci-agent-runtime\/repositories\/ask-[a-f0-9]{64}$/);
  const request = startProcess.mock.calls[0]?.[1];
  expect(request?.command).toEqual(["node", "-e", expect.stringContaining("empty workspace"), workspace]);
  expect(request?.env).toBeUndefined();
  expect(request?.stdin).toBeUndefined();
  followProcess.mockResolvedValueOnce({ process: { processId: "different", state: "PROCESS_STATE_EXITED", exitCode: 0 },
    offsets: { stdout: 0, stderr: 0 } });
  await expect(createAxMrAskWorkspace({ taskId: "specific-question", taskRef: task, guest })).rejects.toThrow("was not initialized");
});

it("uploads only native authentication and sealed stdin evidence, with a cleared process environment", async () => {
  const writeFile = vi.fn<AxGuestClient["writeFile"]>().mockResolvedValue(undefined);
  const prompt = axMrAskEvidencePrompt("What moved?", '{"oldPath":"old","newPath":"new"}', '{"notes":["published"]}');
  await prepareAxCodexEvidenceExecution({ writeFile } as unknown as AxGuestClient, task, {
    executionId: "specific-question", executionRoot: "/workspace/.ci-agent-runtime",
    workspace: "/workspace/.ci-agent-runtime/repositories/ask-specific", prompt,
    modelConfig: ['model="gpt-5.4"', 'model_provider="untrusted"'],
    codexAuth: { path: ".codex/auth.json", content: "synthetic native authentication" },
  });
  expect(writeFile.mock.calls.some(([, file, bytes]) => file.endsWith("/prompt.txt") && bytes.toString() === prompt)).toBe(true);
  const requestBytes = writeFile.mock.calls.find(([, file]) => file.endsWith("/request.json"))?.[2];
  const request = JSON.parse(requestBytes!.toString());
  expect(Object.keys(request.env)).toEqual(["CODEX_HOME", "HOME"]);
  expect(request.files.map((file: { path: string }) => file.path)).toEqual([".codex/auth.json"]);
  expect(request.command).toContain('exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$HOME" CODEX_HOME="$CODEX_HOME" "$@"');
  expect(request.command).toContain('model="gpt-5.4"');
  expect(request.command).toContain("read-only");
  expect(request.command).not.toContain("--yolo");
  expect(request.command).not.toContain('model_provider="untrusted"');
});
