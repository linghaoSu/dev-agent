import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { runnerContextReuseEnabled } from "../apps/server/src/context-reuse.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { Worker } from "../apps/server/src/worker.ts";
import { nativeResumeBindingForTask } from "../apps/server/src/worker-support/misc.ts";
import { workspaceContainerPathForTask } from "../apps/server/src/workspace-container-path.ts";

describe("Worker Codex gateway history", () => {
  it.each(["gateway", "legacy native", "legacy native without host root", "gateway without host root"] as const)("handles inherited review context from %s", async (source) => {
    const root = await mkdtemp(path.join(tmpdir(), "worker-gateway-resume-"));
    try {
      const store = new InMemoryStore();
      const credentialId = "fixture-cred";
      await store.createCredential({ id: credentialId, agent: "codex", method: "apikey", label: "fixture",
        ownerGitlabUserId: 1, ownerUsername: "owner" });
      const headSha = "a".repeat(40);
      const target = { project: { id: 1, pathWithNamespace: "test/project" }, mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" },
        agent: "codex" as const, generation: 1, headSha };
      const hostRoot = source.includes("without host root") ? undefined : root;
      const gatewaySource = source.startsWith("gateway");
      const prior = await store.createTask({ ...target, trigger: "SLASH_REVIEW", payload: { providerResolved: gatewaySource
        ? { actual: "custom", gateway: "codex-apikey", credentialId }
        : { actual: "default", nativeMethod: "apiKey", credentialId } } });
      const next = await store.createTask({ ...target, trigger: "SLASH_FIX", payload: {} });
      const previous = { source: "task" as const, taskId: prior.id, taskTrigger: prior.trigger, projectId: prior.project.id,
        mergeRequestIid: prior.mergeRequest!.iid, generation: prior.generation, headSha: prior.headSha };
      const reuse = runnerContextReuseEnabled("mr_fix_plan", previous);
      const home = path.join(root, "generation");
      const sessions = path.join(home, "sessions");
      const filePath = path.join(sessions, "rollout-fixture.jsonl");
      await mkdir(sessions, { recursive: true });
      const rollout = JSON.stringify({ type: "session_meta", payload: { id: "known-session",
        cwd: workspaceContainerPathForTask(next), ciAgent: nativeResumeBindingForTask(next, reuse.target, previous, credentialId) } }) + "\n";
      await writeFile(filePath, rollout);
      const nativeSessions = path.join(root, credentialId, "sessions");
      await mkdir(nativeSessions, { recursive: true });
      await writeFile(path.join(nativeSessions, "rollout-old.jsonl"), rollout);
      const release = vi.fn(async () => undefined);
      const prepare = vi.fn(async () => ({ home, sessionsHostPath: sessions, release }));
      const worker = new Worker(store, loadConfig({ CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: hostRoot }), {} as never, undefined, {
        resolveCredentialAttribution: async () => ({ credentialId, ownerUsername: "owner", label: "fixture", source: "project", method: "apikey" }),
        ...(hostRoot ? { codexGatewayHistory: { prepare } } : {}),
      });

      const result = await (worker as unknown as {
        tryPrepareNativeResume(task: typeof next, context: typeof reuse, prior: typeof previous): Promise<unknown>;
      }).tryPrepareNativeResume(next, reuse, previous);
      if (source === "gateway") {
        expect(result).toMatchObject({ sessionId: "known-session", sessionFilePath: filePath,
          status: { fallbackUsed: false }, gatewayHistory: { credentialId } });
        expect(prepare).toHaveBeenCalledWith(credentialId, { taskId: next.id });
        expect(release).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ status: { fallbackUsed: true, failedReason: expect.stringContaining(gatewaySource
          ? "Gateway history is unavailable" : "falling back to text context") } });
        expect(result).not.toHaveProperty("sessionId");
        expect(prepare).not.toHaveBeenCalled();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("retained gateway history readiness", () => {
  it.each([true, false])("inspects only the retained container and releases only a matching mount (%s)", async (mounted) => {
    const root = await mkdtemp(path.join(tmpdir(), "worker-retained-gateway-"));
    try {
      const store = new InMemoryStore();
      const credential = { credentialId: "fixture-key", ownerUsername: "owner", label: "fixture", source: "project" as const, method: "apikey" as const };
      await store.createCredential({ id: credential.credentialId, method: "apikey", agent: "codex",
        label: credential.label, ownerGitlabUserId: 1, ownerUsername: credential.ownerUsername });
      const headSha = "e".repeat(40);
      const containerId = "ci-agent-mr-1-7";
      const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/project" },
        mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" }, headSha, containerId, generation: 1, payload: {} });
      await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
      const sessions = path.join(root, "isolated-sessions");
      const docker = vi.fn(async (args: string[]) => {
        if (args.join(" ") !== `container inspect ${containerId}`) throw new Error("unrelated Docker inspection failed");
        return JSON.stringify([{ Config: { Image: "runner:latest" }, State: { Status: "running" }, Mounts: mounted ? [{ Source: sessions }] : [] }]);
      });
      const runner = new DockerAgentRunner(docker);
      vi.spyOn(runner, "ensurePersistentContainer").mockResolvedValue(containerId);
      const release = vi.fn(async (proof: { kind: "mounted"; mounts: () => Promise<readonly string[]> } | { kind: "stopped" }) => {
        if (proof.kind !== "mounted" || !(await proof.mounts()).includes(sessions)) throw new Error("Codex gateway history mount is not visible");
      });
      const worker = new Worker(store, loadConfig({ CODEGRAPH_INIT_ENABLED: "false", CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: root }), runner,
        undefined, {
          workspaceProvider: { prepareMergeRequest: async () => ({ workspacePath: root, headSha }) } as never,
          codexGatewayHistory: { prepare: async () => ({ home: root, sessionsHostPath: sessions, release }) },
        });
      const pending = (worker as unknown as {
        prepareMergeRequestTask(current: typeof task, runOwner: string, input: typeof credential): Promise<unknown>;
      }).prepareMergeRequestTask((await store.getTask(task.id))!, "owner", credential);
      if (mounted) await expect(pending).resolves.toMatchObject({ containerId });
      else await expect(pending).rejects.toThrow("Codex gateway history mount is not visible");
      expect(docker.mock.calls).toEqual([[["container", "inspect", containerId]]]);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
