import { mkdir, mkdtemp, rm, stat, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deliveryCapability,
  proxyTokenDeliveryFor,
  sweepProxyTokenDirs,
  writeProxyTokenFile,
  PROXY_TOKEN_DIR,
  PROXY_TOKEN_SWEEP_DEFAULT_AGE_MS,
  ProxyTokenFileError,
} from "../apps/server/src/proxy-token-file.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "proxy-token-file-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const capable = {
  retained: false,
  imageSupportsTokenFile: true,
  hostRootConfigured: true,
};

describe("deliveryCapability", () => {
  it("only reaches file delivery when all three facts hold", () => {
    expect(deliveryCapability(capable)).toBe("file");
  });

  it("stays on env for retained containers, old images and missing host root", () => {
    expect(deliveryCapability({ ...capable, retained: true })).toBe("env");
    expect(deliveryCapability({ ...capable, imageSupportsTokenFile: false })).toBe("env");
    expect(deliveryCapability({ ...capable, hostRootConfigured: false })).toBe("env");
  });
});

describe("proxyTokenDeliveryFor", () => {
  it("requires capability, the copilot route and a token actually in hand", () => {
    for (const capability of ["env", "file"] as const) {
      for (const provider of ["copilot", "default"] as const) {
        for (const tokenAvailable of [true, false]) {
          expect(proxyTokenDeliveryFor({ capability, provider, tokenAvailable })).toBe(
            capability === "file" && provider === "copilot" && tokenAvailable ? "file" : "env",
          );
        }
      }
    }
  });
});

describe("writeProxyTokenFile", () => {
  it("writes a 0600 file in a 0700 dir and reports the host-namespace path", async () => {
    const handle = await writeProxyTokenFile(
      { credentialsRoot: root, credentialsRootHost: "/host/creds" },
      "task_1",
      "tok-abc",
    );

    expect(handle.hostPath).toBe(`/host/creds/${PROXY_TOKEN_DIR}/task_1/proxy-token`);
    const serverFile = path.join(root, PROXY_TOKEN_DIR, "task_1", "proxy-token");
    // 尾随换行会被 CLI 当作令牌的一部分，两侧都必须逐字相等。
    expect(await readFile(serverFile, "utf8")).toBe("tok-abc");
    expect((await stat(serverFile)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(serverFile))).mode & 0o777).toBe(0o700);
  });

  it("cleanup removes the whole task dir and is idempotent", async () => {
    const handle = await writeProxyTokenFile(
      { credentialsRoot: root, credentialsRootHost: "/host/creds" },
      "task_1",
      "tok-abc",
    );

    await handle.cleanup();
    await expect(stat(path.join(root, PROXY_TOKEN_DIR, "task_1"))).rejects.toThrow();
    await expect(handle.cleanup()).resolves.toBeUndefined();
  });

  it("throws when the host root is unset, so the caller falls back to env", async () => {
    await expect(writeProxyTokenFile({ credentialsRoot: root }, "task_1", "tok"))
      .rejects.toBeInstanceOf(ProxyTokenFileError);
  });

  it("rejects a task id that could escape the token root, writing nothing", async () => {
    for (const taskId of ["../evil", "a/b", "", "."]) {
      await expect(writeProxyTokenFile({ credentialsRoot: root, credentialsRootHost: "/h" }, taskId, "tok"))
        .rejects.toBeInstanceOf(ProxyTokenFileError);
    }
    await expect(stat(path.join(root, PROXY_TOKEN_DIR))).rejects.toThrow();
  });

  it("leaves no empty dir behind when the file write itself fails", async () => {
    // 磁盘满 / 只读挂载这类故障会连续发生；残留空目录要等 24h sweep 才清，期间会
    // 一路累积。用一个已存在的同名目录顶掉令牌文件路径，让写入必然失败。
    const taskDir = path.join(root, PROXY_TOKEN_DIR, "task_x");
    await mkdir(path.join(taskDir, "proxy-token"), { recursive: true });

    await expect(writeProxyTokenFile({ credentialsRoot: root, credentialsRootHost: "/h" }, "task_x", "tok"))
      .rejects.toThrow();
    await expect(stat(taskDir)).rejects.toThrow();
  });
});

describe("sweepProxyTokenDirs", () => {
  async function seed(taskId: string, ageMs: number): Promise<string> {
    const dir = path.join(root, PROXY_TOKEN_DIR, taskId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "proxy-token"), "tok");
    const when = new Date(Date.now() - ageMs);
    await utimes(dir, when, when);
    return dir;
  }

  it("removes only dirs older than the threshold", async () => {
    const stale = await seed("old", 2 * 60 * 60 * 1000);
    const fresh = await seed("new", 60 * 1000);

    expect(await sweepProxyTokenDirs({ credentialsRoot: root }, { olderThanMs: 60 * 60 * 1000 })).toBe(1);
    await expect(stat(stale)).rejects.toThrow();
    await expect(stat(fresh)).resolves.toBeDefined();
  });

  it("defaults to 24h, so a dir from a task still running is kept", async () => {
    expect(PROXY_TOKEN_SWEEP_DEFAULT_AGE_MS).toBe(24 * 60 * 60 * 1000);
    const recent = await seed("running", 6 * 60 * 60 * 1000);

    expect(await sweepProxyTokenDirs({ credentialsRoot: root })).toBe(0);
    await expect(stat(recent)).resolves.toBeDefined();
  });

  it("returns 0 when the token root does not exist", async () => {
    expect(await sweepProxyTokenDirs({ credentialsRoot: path.join(root, "absent") })).toBe(0);
  });
});
