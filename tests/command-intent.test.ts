import { describe, expect, it } from "vitest";
import { describeCommand, unwrapCommand } from "../packages/shared/src/command-intent.ts";

describe("command intent", () => {
  it("unwraps the runner's bash and sandbox wrappers", () => {
    expect(unwrapCommand("/bin/bash -lc 'git status --short'")).toBe("git status --short");
    expect(unwrapCommand("/bin/bash -lc \"rtk ls -la\"")).toBe("rtk ls -la");
    // Already-bare commands pass through untouched.
    expect(unwrapCommand("pnpm typecheck")).toBe("pnpm typecheck");
  });

  it("names the action and its object for the common tools", () => {
    expect(describeCommand("/bin/bash -lc 'rtk rg -n \"loadConfig\" apps'"))
      .toMatchObject({ kind: "search", label: "搜索代码", detail: "loadConfig" });
    expect(describeCommand("/bin/bash -lc 'rtk git diff --stat origin/main...HEAD'"))
      .toMatchObject({ kind: "vcs", label: "查看差异" });
    expect(describeCommand("pnpm vitest run tests/runner.test.ts"))
      .toMatchObject({ kind: "test", label: "运行测试" });
    expect(describeCommand("pnpm typecheck")).toMatchObject({ kind: "test", label: "类型检查" });
    expect(describeCommand("pnpm install --frozen-lockfile"))
      .toMatchObject({ kind: "build", label: "安装依赖" });
  });

  /**
   * `sed -n '1,240p' f` READS a file and `sed -i` REWRITES it. Collapsing the
   * two would label a mutation as a read — the single most misleading thing
   * this classifier could do.
   */
  it("distinguishes reading a file range from rewriting it", () => {
    expect(describeCommand("/bin/bash -lc \"sed -n '120,240p' apps/server/src/config.ts\""))
      .toMatchObject({ kind: "read", label: "读取文件", detail: "src/config.ts · 120–240 行" });
    expect(describeCommand("sed -i 's/a/b/' src/app.ts"))
      .toMatchObject({ kind: "edit", label: "改写文件" });
  });

  /**
   * Agent commands are `a && b && c` chains; the FIRST real segment is what
   * the step was after, and later segments are almost always head/jq shaping
   * of that same result.
   */
  it("classifies a chain by its first meaningful segment", () => {
    expect(describeCommand("/bin/bash -lc 'rtk git status --short && rtk git log --oneline -8 | rtk head -20'"))
      .toMatchObject({ label: "查看工作区状态" });
    // Scaffolding is stepped over rather than reported as the action.
    expect(describeCommand("/bin/bash -lc 'cd /repo && rtk rg --files packages'"))
      .toMatchObject({ label: "枚举文件" });
    expect(describeCommand("/bin/bash -lc 'SESSION_ID=abc rtk codegraph explore \"loadConfig\"'"))
      .toMatchObject({ kind: "search", label: "检索代码图" });
  });

  it("reaches the real command inside a conditional or command substitution", () => {
    expect(describeCommand("/bin/bash -lc 'if [ -d .codegraph ]; then rtk codegraph explore \"x\"; fi'"))
      .toMatchObject({ label: "检索代码图" });
    expect(describeCommand("/bin/bash -lc 'desc=$(glab api projects/941/merge_requests/1)'"))
      .toMatchObject({ kind: "network", label: "调用 GitLab API" });
  });

  /**
   * A confidently wrong summary is worse than none, so anything the
   * classifier cannot read falls back to the caller's generic label.
   */
  it("returns nothing rather than guessing at unrecognised shell", () => {
    expect(describeCommand("/bin/bash -lc 'for k in A B; do printf \"%s\\n\" \"$k\"; done'")).toBeUndefined();
    expect(describeCommand("")).toBeUndefined();
  });
});
