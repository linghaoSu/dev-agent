import { expect, it, vi } from "vitest";
import { createAxCodexSessionPolicy } from "../apps/server/src/runtime/ax/session/codex-session-policy.ts";

const workspace = "/workspace/.ci-agent-runtime/repositories/review";
const threadId = "019b3b86-58ab-73b8-b673-561f888b09dd";
const anotherThread = "019b3b86-58ab-73b8-b673-561f888b09ee";

function fixture(existingThread = true) {
  const assertOwner = vi.fn(async () => {});
  const projectTrust = vi.fn<() => Promise<"trusted" | "untrusted" | undefined>>().mockResolvedValue("trusted");
  const policy = createAxCodexSessionPolicy({ workspace, executorId: "workspace-executor",
    threadId: existingThread ? threadId : undefined, assertOwner, projectTrust, requirements: async () => null });
  return { policy, assertOwner, projectTrust };
}

it("keeps the workspace terminal on the authenticated thread and its external executor", async () => {
  const { policy, assertOwner } = fixture();
  await expect(policy.authorize({ id: 1, method: "turn/start", params: { threadId, cwd: "/other", modelProvider: "other",
    inputs: "ignored", environments: [{ environmentId: "local", cwd: "/other" }],
    input: [{ type: "text", text: "next message", embedded: "/other" }],
  } })).resolves.toEqual({ forward: { id: 1, method: "turn/start", params: { threadId, cwd: workspace,
    environments: [{ environmentId: "workspace-executor", cwd: workspace }],
    input: [{ type: "text", text: "next message", text_elements: [] }],
  } } });
  expect(assertOwner).toHaveBeenCalledTimes(1);
  for (const request of [
    { id: 2, method: "thread/read", params: { threadId: anotherThread } },
    { id: 3, method: "thread/resume", params: { threadId, path: "/other" } },
    { id: 4, method: "config/read", params: { cwd: "/other" } },
    { id: 5, method: "account/logout" },
    { id: 6, method: "config/batchWrite", params: {} },
  ]) await expect(policy.authorize(request)).resolves.toEqual({ denied: true });
  assertOwner.mockRejectedValueOnce(new Error("Session has closed"));
  await expect(policy.authorize({ id: 7, method: "thread/read", params: { threadId } })).rejects.toThrow("Session has closed");
});

it("uses signed-in trust and binds a new thread to the original upstream reply", async () => {
  const { policy, projectTrust } = fixture(false);
  const start = { id: 1, method: "thread/start", params: { cwd: workspace } };
  projectTrust.mockResolvedValueOnce(undefined);
  await expect(policy.authorize(start)).resolves.toEqual({ denied: true });
  await expect(policy.authorize({ id: 9, method: "config/read", params: { cwd: workspace } })).resolves.toEqual({
    id: 9, result: { config: { projects: { [workspace]: { trust_level: "trusted" } } }, origins: {}, layers: [] },
  });
  const decisions = await Promise.all([policy.authorize(start), policy.authorize({ ...start, id: 2 })]);
  expect(decisions.filter(result => "forward" in result)).toHaveLength(1);
  const accepted = decisions.find(result => "forward" in result)!;
  await expect(policy.confirmStartedThread(3, { cwd: workspace, thread: { id: threadId } })).rejects.toThrow("unbound thread");
  await expect(policy.confirmStartedThread(accepted.forward.id!, { cwd: "/other", thread: { id: threadId } })).rejects.toThrow("unbound thread");
  await expect(policy.confirmStartedThread(accepted.forward.id!, { cwd: workspace, thread: { id: threadId } })).resolves.toBe(threadId);
  await expect(policy.authorize({ id: 4, method: "thread/read", params: { threadId } })).resolves.toMatchObject({ forward: { method: "thread/read" } });
});

it("lets an owner trust only this workspace through native folder consent", async () => {
  const policy = createAxCodexSessionPolicy({ workspace, executorId: "remote", allowWorkspaceTrust: true,
    assertOwner: async () => {}, projectTrust: async () => undefined, requirements: async () => null });
  const edit = { keyPath: `projects.${JSON.stringify(workspace)}.trust_level`, mergeStrategy: "replace", value: "trusted" };
  const request = { id: 1, method: "config/batchWrite", params: { edits: [edit], reloadUserConfig: true } };
  await expect(policy.authorize({ ...request, params: { ...request.params, filePath: "/other/config" } })).resolves.toEqual({ denied: true });
  await expect(policy.authorize({ ...request, params: { ...request.params, edits: [edit, { ...edit, keyPath: "mcp_servers" }] } }))
    .resolves.toEqual({ denied: true });
  await expect(policy.authorize(request)).resolves.toEqual({ forward: request });
  await expect(policy.authorize({ id: 2, method: "thread/start", params: { cwd: workspace } })).resolves.toEqual({ denied: true });
  expect(policy.confirmWorkspaceTrust({ status: "ok", version: "fixture", filePath: "/private/config" })).toEqual({
    status: "ok", version: "fixture", filePath: `${workspace}/.codex/config.toml`,
  });
  await expect(policy.authorize({ id: 3, method: "thread/start", params: { cwd: workspace } })).resolves.toMatchObject({
    forward: { method: "thread/start", params: { cwd: workspace } },
  });
});
