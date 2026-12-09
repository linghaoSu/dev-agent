import { expect, it, vi } from "vitest";

import { readAxExecutionCredentialTokens } from "../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts";
import { createAxMrAskWorkspace } from "../apps/server/src/runtime/ax/review/ax-mr-ask-readonly.ts";
import { buildReviewQuestionPrompt } from "../apps/server/src/review-question-prompt.ts";
import { buildCodexEvidenceCommand } from "../packages/runner/src/commands.ts";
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
  followProcess.mockResolvedValueOnce({ process: { processId: "prepare", state: "PROCESS_STATE_EXITED", exitCode: 1 },
    offsets: { stdout: 0, stderr: 0 } });
  await expect(createAxMrAskWorkspace({ taskId: "specific-question", taskRef: task, guest })).rejects.toThrow("was not initialized");
});

it("uploads only native authentication and sealed stdin evidence, with a cleared process environment", async () => {
  const writeFile = vi.fn<AxGuestClient["writeFile"]>().mockResolvedValue(undefined);
  const prompt = buildReviewQuestionPrompt("What moved?", '{"oldPath":"old","newPath":"new"}', '{"notes":["published"]}');
  const authContent = JSON.stringify({ tokens: { access_token: "synthetic-native-credential" } });
  const execution = await prepareAxCodexEvidenceExecution({ writeFile } as unknown as AxGuestClient, task, {
    executionId: "specific-question", executionRoot: "/workspace/.ci-agent-runtime",
    workspace: "/workspace/.ci-agent-runtime/repositories/ask-specific", prompt,
    modelConfig: ['model="gpt-6.2-sol"', 'model_provider="untrusted"'],
    codexAuth: { path: ".codex/auth.json", content: authContent },
    proxyEnv: { HTTPS_PROXY: "https://proxy.example", NO_PROXY: "localhost,127.0.0.1", GITLAB_TOKEN: "synthetic-excluded" },
  });
  expect(writeFile.mock.calls.some(([, file, bytes]) => file.endsWith("/prompt.txt") && bytes.toString() === prompt)).toBe(true);
  const requestBytes = writeFile.mock.calls.find(([, file]) => file.endsWith("/request.json"))?.[2];
  const request = JSON.parse(requestBytes!.toString());
  expect(request.env).toMatchObject({
    CI_AGENT_RUNNER_AGENT: "codex", HTTPS_PROXY: "https://proxy.example", NO_PROXY: "localhost,127.0.0.1",
  });
  expect(Object.keys(request.env)).toEqual(["CI_AGENT_RUNNER_AGENT", "CODEX_HOME", "HOME", "HTTPS_PROXY", "NO_PROXY"]);
  const guestReader = {
    async *readFile(_task: typeof task, file: string) {
      yield Buffer.from(file === execution.requestPath ? requestBytes!.toString() : authContent);
    },
  };
  await expect(readAxExecutionCredentialTokens(guestReader as unknown as AxGuestClient, execution, "codex"))
    .resolves.toContain("synthetic-native-credential");
  expect(request.files.map((file: { path: string }) => file.path)).toEqual([".codex/auth.json"]);
  expect(request.command).toContain('exec env -i PATH=/usr/local/bin:/usr/bin:/bin DISABLE_AUTOUPDATER=1 HOME="$HOME" CODEX_HOME="$CODEX_HOME" HTTPS_PROXY="$HTTPS_PROXY" NO_PROXY="$NO_PROXY" "$@"');
  expect(request.command).toContain('model="gpt-6.2-sol"');
  expect(request.command).toContain("read-only");
  expect(request.command).toContain("check_for_update_on_startup=false");
  expect(request.command).not.toContain("--yolo");
  expect(request.command).not.toContain('model_provider="untrusted"');
});


it("pins the verified evidence model and refuses a different model before execution", () => {
  const workspace = "/workspace/ask";
  expect(buildCodexEvidenceCommand({ workspace })).toContain('model="gpt-6.2-sol"');
  expect(() => buildCodexEvidenceCommand({ workspace, config: ['model="gpt-5.5"'] }))
    .toThrow("require the verified Codex model");
});

it("passes only the scoped gateway token to the evidence-only process", async () => {
  const writeFile = vi.fn<AxGuestClient["writeFile"]>().mockResolvedValue(undefined);
  await prepareAxCodexEvidenceExecution({ writeFile } as unknown as AxGuestClient, task, {
    executionId: "gateway-question", executionRoot: "/workspace/.ci-agent-runtime",
    workspace: "/workspace/.ci-agent-runtime/repositories/ask-specific", prompt: "Pinned diff",
    gateway: { token: "synthetic-question-token", routingOverrides: ["model_provider=ci_agent_chatgpt_oauth"] },
    proxyEnv: { GITLAB_TOKEN: "synthetic-excluded" },
  });
  const requestBytes = writeFile.mock.calls.find(([, file]) => file.endsWith("/request.json"))?.[2];
  const request = JSON.parse(requestBytes!.toString());
  expect(request.env.CODEX_API_KEY).toBe("synthetic-question-token");
  expect(request.env).not.toHaveProperty("GITLAB_TOKEN");
  expect(request.files).toEqual([]);
  expect(request.command).toContain("model_provider=ci_agent_chatgpt_oauth");
  expect(request.command).toContain("read-only");
  expect(request.command).not.toContain("--yolo");
  expect(request.command[2]).toContain('CODEX_API_KEY="$CODEX_API_KEY"');
  expect(request.command[2]).toContain('mkdir -p "$CODEX_HOME" && exec env -i');
});
