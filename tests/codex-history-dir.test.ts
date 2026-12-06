import { describe, expect, it } from "vitest";

import {
  codexHistoryDirForRun,
  codexHistoryDirForTask,
  resolveCodexHistoryDir,
} from "../apps/server/src/runtime/docker/codex-history-dir.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InvalidCredentialStorageDirError } from "../apps/server/src/credential-dirs.ts";
import { MissingCredentialInjectionError, type CredentialInjection } from "../apps/server/src/credential-injection.ts";
import { mergeProviderResolvedPayload } from "../apps/server/src/provider-config.ts";
import type { Task } from "../packages/shared/src/index.ts";

const enforce = {
  codexHome: "/srv/codex-home",
  credentialsRoot: "/srv/credentials",
  credentialsRootHost: "/opt/credentials",
} as unknown as AppConfig;

const injection: CredentialInjection = {
  credentialId: "cred-a",
  agent: "codex",
  method: "oauth",
  hostDir: "/opt/credentials/cred-a",
  serverDir: "/srv/credentials/cred-a",
};

function taskWithCredential(credentialId?: string): Task {
  const payload = credentialId
    ? mergeProviderResolvedPayload({}, { provider: "default" } as never, {
      credential: { credentialId, ownerUsername: "alice", label: "A", source: "project" },
    })
    : {};
  return { id: "t1", agent: "codex", payload } as unknown as Task;
}

describe("codexHistoryDirForRun", () => {
  it("returns no directory at all in enforce when no credential was resolved", () => {
    expect(codexHistoryDirForRun(enforce, undefined)).toBeUndefined();
  });

  it("returns the credential directory actually mounted for this run", () => {
    expect(codexHistoryDirForRun(enforce, injection)).toBe("/srv/credentials/cred-a");
  });

  it("returns undefined for a copilot route with no server dir instead of falling back", () => {
    const copilot: CredentialInjection = { credentialId: "cred-c", agent: "codex", method: "copilot" };
    expect(codexHistoryDirForRun(enforce, copilot)).toBeUndefined();
  });

  it("narrows a retained MR container to the mounted credential dir once the caller is wired", () => {
    // 接线后（injection 对象存在）retained 容器只挂这一条凭证目录，历史也只能从它读。
    expect(codexHistoryDirForRun(enforce, injection, { retained: true })).toBe("/srv/credentials/cred-a");
    // copilot 路由零凭证挂载：没有可读目录，而不是回落全局目录。
    const copilot: CredentialInjection = { credentialId: "cred-c", agent: "codex", method: "copilot" };
    expect(codexHistoryDirForRun(enforce, copilot, { retained: true })).toBeUndefined();
    // 未接线的 retained 调用点仍三目录全挂，读全局目录。
    expect(codexHistoryDirForRun(enforce, undefined, { retained: true })).toBe("/srv/codex-home");
  });
});

describe("codexHistoryDirForTask", () => {
  it("returns the global CODEX_HOME in enforce for a task with no credential id", () => {
    expect(codexHistoryDirForTask(enforce, taskWithCredential())).toBe("/srv/codex-home");
  });

  it("rebuilds the credential directory from the stamped credential id", () => {
    expect(codexHistoryDirForTask(enforce, taskWithCredential("cred-a"))).toBe("/srv/credentials/cred-a");
  });

  it("returns undefined rather than throwing for an unusable credential id", () => {
    expect(codexHistoryDirForTask(enforce, taskWithCredential("../escape"))).toBeUndefined();
  });

  it("keeps the global CODEX_HOME for a retained MR container, which stays fully mounted", () => {
    // MR 审查/修复任务跑在留存容器里，enforce 下仍三目录全挂，rollout 落在全局
    // CODEX_HOME；按 credentialId 去读会让任务详情的 subagent 线程恒空。
    const task = { ...taskWithCredential("cred-a"), containerId: "ci-agent-mr-1" } as unknown as Task;
    expect(codexHistoryDirForTask(enforce, task)).toBe("/srv/codex-home");
  });
});

describe("resolveCodexHistoryDir", () => {
  const getCredential = async (id: string) => ({ method: "oauth" as const, storageDir: id, id });

  it("resolves the credential directory from the attribution resolver, not the payload", async () => {
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential(),
      resolveCredentialAttribution: async () => ({ credentialId: "cred-a", ownerUsername: "alice", label: "A", source: "project" as const }),
      getCredential,
    })).resolves.toEqual({ dir: "/srv/credentials/cred-a", credentialId: "cred-a" });
  });

  it("falls back to the payload credential when no resolver is wired", async () => {
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      getCredential,
    })).resolves.toEqual({ dir: "/srv/credentials/cred-a", credentialId: "cred-a" });
  });

  it("reads no directory (never the global CODEX_HOME) when the store lookup throws", async () => {
    // 查询异常的任务启动前会按「凭证门禁 / 凭证注入查询异常」重试或失败，不会挂全局目录。
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      getCredential: () => Promise.reject(new Error("db down")),
    })).resolves.toEqual({ dir: undefined, credentialId: undefined });
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      retained: true,
      getCredential: () => Promise.reject(new Error("db down")),
    })).resolves.toEqual({ dir: undefined, credentialId: undefined });
  });

  it("reads no directory at all when the failure is a decided rejection, not an outage", async () => {
    // 判定明确的错误若 fail-open 到全局目录，就是在 enforce 下跨凭证读会话历史。
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      getCredential: () => Promise.reject(new InvalidCredentialStorageDirError("bad dir")),
    })).resolves.toEqual({ dir: undefined, credentialId: undefined });
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      getCredential: () =>
        Promise.reject(new MissingCredentialInjectionError("no-credential", "internal", "user")),
    })).resolves.toEqual({ dir: undefined, credentialId: undefined });
  });

  it("narrows a retained container to its credential dir and reports the credential", async () => {
    // 上下文复用阶段会自行解析 injection，随后容器也按它收窄挂载，两处必须同源。
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      retained: true,
      getCredential,
    })).resolves.toEqual({ dir: "/srv/credentials/cred-a", credentialId: "cred-a" });
  });

  it("returns undefined when enforce resolves no credential at all", async () => {
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential(),
      getCredential,
    })).resolves.toEqual({ dir: undefined, credentialId: undefined });
  });

  it("keeps the retained decided-rejection fallback on the mounted global directory", async () => {
    await expect(resolveCodexHistoryDir({
      config: enforce,
      task: taskWithCredential("cred-a"),
      retained: true,
      getCredential: () => Promise.reject(new InvalidCredentialStorageDirError("bad dir")),
    })).resolves.toEqual({ dir: "/srv/codex-home", credentialId: undefined });
  });
});
