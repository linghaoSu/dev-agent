/**
 * 能力模块边界的 CI 检查（consolidation-plan-2026-11 §2.3、§2.4，阶段一 1.2 M2）。
 *
 * 规则见 tests/helpers/module-boundary.ts 的 boundaryRuleOf：内核不得引用能力模块或共用服务、
 * 能力模块之间不得互相引用、共用服务不得引用能力模块。现有越界边记在
 * tests/fixtures/module-boundary-baseline.json，粒度是文件对：不得新增越界的文件对，消除的要从基线删掉（棘轮）。
 * 已在基线里的文件对上多引一个符号检测不到（debt-list D-16）。
 *
 * 放在 validate job 的 `pnpm test` 里运行，不加依赖、不改 CI 配置。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { boundaryAreaOf, boundaryRuleOf, portValueImports, runnerTransportImports, scanBoundaryViolations } from "./helpers/module-boundary.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.join(here, "../apps/server/src");
const BASELINE_PATH = path.join(here, "fixtures/module-boundary-baseline.json");

interface BaselineEdge {
  from: string;
  to: string;
  rule: string;
  owner: string;
}

const baseline = (JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { edges: BaselineEdge[] }).edges;
const keyOf = (edge: { from: string; to: string }) => `${edge.from} -> ${edge.to}`;
// 扫描整棵源码树一次，几个用例共用（逐个扫描会让 validate 的慢用例名单多出固定噪音）。
const violations = scanBoundaryViolations(SRC_ROOT);

describe("module boundary", () => {
  it("adds no new cross-boundary import beyond the baseline", () => {
    const allowed = new Set(baseline.map(keyOf));
    const added = violations
      .filter((edge) => !allowed.has(keyOf(edge)))
      .map((edge) => `${keyOf(edge)} (${edge.rule})`);
    // 新的越界引用：改走 src/ports/ 下的端口，不要往基线里加。
    expect(added).toEqual([]);
  });

  it("keeps no baseline entry that no longer exists (the baseline only shrinks)", () => {
    const actual = new Set(violations.map(keyOf));
    const stale = baseline.filter((edge) => !actual.has(keyOf(edge))).map(keyOf);
    // 这些边已经消除：从 tests/fixtures/module-boundary-baseline.json 删掉。
    expect(stale).toEqual([]);
  });

  it("gives every baseline entry an owner, a matching rule and no duplicate", () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const edge of baseline) {
      if (!edge.owner?.trim()) problems.push(`${keyOf(edge)}: no owner`);
      const rule = boundaryRuleOf(boundaryAreaOf(edge.from), boundaryAreaOf(edge.to));
      if (rule !== edge.rule) problems.push(`${keyOf(edge)}: rule ${edge.rule}, actual ${rule ?? "none"}`);
      if (seen.has(keyOf(edge))) problems.push(`${keyOf(edge)}: duplicate`);
      seen.add(keyOf(edge));
    }
    expect(problems).toEqual([]);
  });

  it("keeps src/ports type-only", () => {
    expect(portValueImports(SRC_ROOT)).toEqual([]);
  });

  it("classifies files by directory first, then by the transitional file-name patterns", () => {
    expect(boundaryAreaOf("modules/index.ts")).toEqual({ kind: "composition-root" });
    expect(boundaryAreaOf("modules/settings-entries.ts")).toEqual({ kind: "composition-root" });
    expect(boundaryAreaOf("modules/review-view/run.ts")).toEqual({ kind: "module", name: "review-view" });
    expect(boundaryAreaOf("services/code-index/code-index.ts")).toEqual({ kind: "service", name: "code-index" });
    expect(boundaryAreaOf("modules/review-view/http/views.ts")).toEqual({ kind: "module", name: "review-view" });
    expect(boundaryAreaOf("modules/project-profile/http/project-dependency.ts")).toEqual({ kind: "module", name: "project-profile" });
    // 画像路由已搬进 modules/project-profile/http/（P2-5a），http/ 下同名前缀的文件按内核处理，不再按文件名归画像。
    expect(boundaryAreaOf("http/project-dependency.ts")).toEqual({ kind: "kernel" });
    expect(boundaryAreaOf("project-profile.ts")).toEqual({ kind: "module", name: "project-profile" });
    expect(boundaryAreaOf("ports/review-lifecycle.ts")).toEqual({ kind: "kernel" });
    expect(boundaryAreaOf("http/task-enqueue.ts")).toEqual({ kind: "kernel" });
  });

  it("allows module -> kernel, module -> service and the composition root, and nothing else across areas", () => {
    const kernel = { kind: "kernel" } as const;
    const root = { kind: "composition-root" } as const;
    const view = { kind: "module", name: "review-view" } as const;
    const profile = { kind: "module", name: "project-profile" } as const;
    const index = { kind: "service", name: "code-index" } as const;
    expect(boundaryRuleOf(view, kernel)).toBeUndefined();
    expect(boundaryRuleOf(view, index)).toBeUndefined();
    expect(boundaryRuleOf(view, view)).toBeUndefined();
    expect(boundaryRuleOf(root, view)).toBeUndefined();
    expect(boundaryRuleOf(kernel, root)).toBeUndefined();
    expect(boundaryRuleOf(kernel, view)).toBe("kernel-imports-module");
    expect(boundaryRuleOf(kernel, index)).toBe("kernel-imports-service");
    expect(boundaryRuleOf(view, profile)).toBe("module-imports-module");
    expect(boundaryRuleOf(index, view)).toBe("service-imports-module");
  });
});


describe("runner transport boundary", () => {
  it("keeps remote transport out of the neutral runner and Docker implementation", () => {
    expect(runnerTransportImports(path.join(here, "../packages/runner/src"))).toEqual([]);
  });

  it("rejects static, dynamic, and package-path imports outside the transport adapters", () => {
    const root = mkdtempSync(path.join(tmpdir(), "runner-boundary-"));
    try {
      mkdirSync(path.join(root, "ax"));
      mkdirSync(path.join(root, "shared"));
      mkdirSync(path.join(root, "substrate"));
      mkdirSync(path.join(root, "transport"));
      writeFileSync(path.join(root, "ax/client.ts"), 'import "@grpc/grpc-js";');
      writeFileSync(path.join(root, "substrate/control.ts"), 'import "../transport/grpc.ts";');
      writeFileSync(path.join(root, "transport/grpc.ts"), 'import "@grpc/grpc-js";');
      writeFileSync(path.join(root, "shared/options.ts"), 'import "../ax/client"; import "../transport/grpc.ts";');
      writeFileSync(path.join(root, "index.ts"), 'export * from "./ax/client.js"; export * from "./substrate/control.ts";');
      writeFileSync(path.join(root, "docker-runner.ts"), 'void import("./ax/client.ts");');
      writeFileSync(path.join(root, "commands.ts"), 'import type { Client } from "@ci-agent/runner/src/ax/client.ts";');
      writeFileSync(path.join(root, "agent-runner.ts"), 'import "@grpc/proto-loader";');

      expect(runnerTransportImports(root)).toEqual([
        "agent-runner.ts -> @grpc/proto-loader",
        "commands.ts -> ax/client.ts",
        "docker-runner.ts -> ax/client.ts",
        "index.ts -> ax/client.ts",
        "index.ts -> substrate/control.ts",
        "shared/options.ts -> ax/client.ts",
        "shared/options.ts -> transport/grpc.ts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("server runtime ports", () => {
  it("rejects AX implementation imports in shared ports and the session manager", () => {
    const root = mkdtempSync(path.join(tmpdir(), "server-port-boundary-"));
    try {
      mkdirSync(path.join(root, "runtime/ax"), { recursive: true });
      mkdirSync(path.join(root, "ports"));
      writeFileSync(path.join(root, "runtime/ax/checkpoint.ts"), "export type Checkpoint = string;");
      writeFileSync(path.join(root, "worker.ts"), 'import type { Checkpoint } from "./runtime/ax/checkpoint.ts";');
      writeFileSync(path.join(root, "session.ts"), 'void import("./runtime/ax/checkpoint.ts");');
      writeFileSync(path.join(root, "ports/execution.ts"), [
        'export type { Checkpoint } from "../runtime/ax/checkpoint.ts";',
        'import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";',
      ].join("\n"));

      expect(scanBoundaryViolations(root)).toEqual([
        { from: "ports/execution.ts", to: "@ci-agent/runner/src/ax/client.ts", rule: "port-imports-ax-implementation" },
        { from: "ports/execution.ts", to: "runtime/ax/checkpoint.ts", rule: "port-imports-ax-implementation" },
        { from: "session.ts", to: "runtime/ax/checkpoint.ts", rule: "session-imports-ax-implementation" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
