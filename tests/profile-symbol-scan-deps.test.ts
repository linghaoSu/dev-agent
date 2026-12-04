// The profile module's symbol-scan assembly and the modules' review context providers, moved out of index.ts
// (consolidation-plan-2026-11「P2 的 MR 拆分」P2-3): containers and storage through the ports, the same paths,
// image and container runs as index.ts used, and the code impact only where hover types (the code index) are on.
import { mkdtempSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { defaultReviewViewHoverConfig, type AppConfig } from "../apps/server/src/config.ts";
import { moduleReviewContext } from "../apps/server/src/modules/index.ts";
import { profileSymbolScanDeps } from "../apps/server/src/modules/project-profile/symbol-scan.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { ContainerExecutionPort, ContainerRun } from "../apps/server/src/ports/container-exec.ts";
import { GOINDEX_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../apps/server/src/runner-image-paths.ts";
import { CodeIndexService } from "../apps/server/src/services/code-index/service.ts";
import { hoverRootStorageArea } from "../apps/server/src/storage-area.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

function configWith(root: string | undefined, codeIndexEnabled = true): Pick<AppConfig, "reviewViewHover"> {
  if (!root) return { reviewViewHover: undefined };
  return { reviewViewHover: { ...defaultReviewViewHoverConfig("/srv"), enabled: true, root, codeIndexEnabled } };
}

function containers(stdout: string) {
  const runs: ContainerRun[] = [];
  const port = {
    runOnce: vi.fn(async (run: ContainerRun) => {
      runs.push(run);
      return { exitCode: 0, stdout, stderr: "", timedOut: false };
    }),
    runnerImage: vi.fn(() => "runner:from-port"),
  } as unknown as ContainerExecutionPort;
  return { port, runs };
}

const deps = (root: string | undefined, codeIndexEnabled = true) => ({
  store: new InMemoryStore(),
  config: configWith(root, codeIndexEnabled),
  prepareCheckout: vi.fn(),
  exportTree: vi.fn(),
  log: vi.fn(),
});

describe("the symbol-scan work area", () => {
  it("keeps the directory index.ts used before: work under the hover root", () => {
    const storage = hoverRootStorageArea({ root: "/srv/hover" });
    expect(storage.dataRoot("symbol-scan-work")).toBe("/srv/hover/work");
    expect(storage.dataRoot("cache")).toBe("/srv/hover/cache");
  });
});

describe("profileSymbolScanDeps (P2-3)", () => {
  it("is absent when hover types or the code index are off, as before", () => {
    const { port } = containers("{}");
    const root = mkdtempSync(path.join(os.tmpdir(), "symbol-scan-"));
    expect(profileSymbolScanDeps(deps(undefined), { containers: port, storage: hoverRootStorageArea({ root }) })).toBeUndefined();
    expect(profileSymbolScanDeps(deps(root, false), { containers: port, storage: hoverRootStorageArea({ root }) })).toBeUndefined();
  });

  it("uses the same stores and work root under the hover root, and the checkout and archive handed in", () => {
    const { port } = containers("{}");
    const root = mkdtempSync(path.join(os.tmpdir(), "symbol-scan-"));
    const handed = deps(root);
    const made = profileSymbolScanDeps(handed, { containers: port, storage: hoverRootStorageArea({ root }) });
    expect(made?.workRoot).toBe(path.join(root, "work"));
    expect(made?.codeIndex.root).toBe(path.join(root, "code-index-symbols"));
    expect((made?.sharedIndex as { root?: string } | undefined)?.root).toBe(path.join(root, "code-index"));
    expect(made?.prepareCheckout).toBe(handed.prepareCheckout);
    expect(made?.exportTree).toBe(handed.exportTree);
  });

  it("builds the index in the symbol-scan area with the runner image, runner and limits index.ts used (P2-4, !551 review)", async () => {
    const { port } = containers("{}");
    const root = mkdtempSync(path.join(os.tmpdir(), "symbol-scan-"));
    const handed = deps(root);
    const made = profileSymbolScanDeps(handed, { containers: port, storage: hoverRootStorageArea({ root }) });
    const build = vi.spyOn(CodeIndexService.prototype, "build")
      .mockResolvedValueOnce({ status: "failed", reason: "tsserver exited" } as never)
      .mockResolvedValueOnce({ status: "built" } as never);
    const input = { projectId: 7, headSha: "abc", headDir: "/head", workDir: "/work" };
    try {
      expect(await made!.buildIndex(input)).toBe("tsserver exited");
      expect(await made!.buildIndex(input)).toBeUndefined();
      expect(build).toHaveBeenCalledTimes(2);
      expect(build).toHaveBeenCalledWith("symbol-scan", input, {
        image: "runner:from-port",
        run: port.runOnce,
        timeoutMs: defaultReviewViewHoverConfig("/srv").codeIndexTimeoutMs,
        fallbackTypescriptDir: HOVER_FALLBACK_TYPESCRIPT_DIR,
        log: handed.log,
      });
    } finally {
      build.mockRestore();
    }
  });

  it("runs Go refs in the runner image through the container port, offline and read-only", async () => {
    const { port, runs } = containers(JSON.stringify({ files: { "main.go": [{ spec: "example.com/m", name: "F", line: 3 }] } }));
    const root = mkdtempSync(path.join(os.tmpdir(), "symbol-scan-"));
    const made = profileSymbolScanDeps(deps(root), { containers: port, storage: hoverRootStorageArea({ root }) });
    const workDir = await mkdtemp(path.join(os.tmpdir(), "go-refs-"));

    const result = await made!.goRefs!({ headDir: "/head", workDir, modules: ["example.com/m"] });

    expect(result).toEqual({ files: { "main.go": [{ spec: "example.com/m", name: "F", line: 3 }] } });
    const requestPath = path.join(workDir, "go-refs-request.json");
    expect(JSON.parse(await readFile(requestPath, "utf8"))).toEqual({ dir: "/head", modules: ["example.com/m"] });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      image: "runner:from-port",
      command: [GOINDEX_PATH, "refs", requestPath],
      mounts: [{ source: workDir, destination: workDir, readOnly: true }],
      network: "none",
      timeoutMs: defaultReviewViewHoverConfig("/srv").codeIndexTimeoutMs,
    });
    expect(runs[0]!.name).toMatch(/^ci-agent-go-refs-[0-9a-f-]{12}$/);
  });

  it("reports a partial Go result as an error rather than a complete one", async () => {
    const { port } = containers(JSON.stringify({ files: {}, truncated: true }));
    const root = mkdtempSync(path.join(os.tmpdir(), "symbol-scan-"));
    const made = profileSymbolScanDeps(deps(root), { containers: port, storage: hoverRootStorageArea({ root }) });
    const workDir = await mkdtemp(path.join(os.tmpdir(), "go-refs-"));
    expect(await made!.goRefs!({ headDir: "/head", workDir, modules: [] })).toEqual({ error: "Go 文件数超过扫描上限，结果不完整" });
  });
});

describe("moduleReviewContext (P2-3)", () => {
  it("always gives the profile's interface change impact, and the review view's code impact only with hover types on", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "review-context-"));
    // Since P3-3 the same call also assembles the profile's prompt context (its GitLab client and log are read only when it runs).
    const promptDeps = { gitlab: () => undefined, log: () => undefined };
    const portsWith = { storage: hoverRootStorageArea({ root }) } as unknown as ModulePorts;
    const on = moduleReviewContext({ store: new InMemoryStore(), config: configWith(root) as never, ...promptDeps }, portsWith);
    expect(on.interfaceChangeImpact).toBeDefined();
    expect(on.codeImpact).toBeDefined();
    const off = moduleReviewContext({ store: new InMemoryStore(), config: configWith(undefined) as never, ...promptDeps }, portsWith);
    expect(off.interfaceChangeImpact).toBeDefined();
    expect(off.codeImpact).toBeUndefined();
  });
});
