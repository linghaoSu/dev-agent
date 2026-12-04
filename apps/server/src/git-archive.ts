/**
 * 把某个提交的源码树导出到目录，不碰工作区的签出（consolidation-plan-2026-11「1.2 的 MR 拆分」M7a）。
 * 从 modules/review-view/hover.ts 原样搬来，函数体不变：审查视图的悬停与按需查询、画像的符号扫描（index.ts）都用它，
 * 内核不再为此引用审查视图模块。modules/review-view/hover.ts 保留同名再导出。
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

/** `git archive <sha> | tar -x -C dir`: a clean tree without touching the workspace's checkout. */
export async function gitArchive(workspacePath: string, sha: string, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const archive = spawn("git", ["-C", workspacePath, "archive", "--format=tar", sha], { stdio: ["ignore", "pipe", "pipe"] });
  const tar = spawn("tar", ["-x", "-C", dir], { stdio: ["pipe", "ignore", "pipe"] });
  let archiveStderr = "";
  let tarStderr = "";
  archive.stderr.on("data", (chunk) => (archiveStderr += String(chunk)));
  tar.stderr.on("data", (chunk) => (tarStderr += String(chunk)));
  archive.stdout.pipe(tar.stdin);
  // The two processes close in no fixed order (tar may finish reading before git is reaped),
  // so the verdict waits for both exit codes.
  const closed = (child: { on(event: "close", listener: (code: number | null) => void): unknown; on(event: "error", listener: (error: Error) => void): unknown }) =>
    new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
  const [archiveCode, tarCode] = await Promise.all([closed(archive), closed(tar)]);
  // Either side may be the cause when both fail (a full disk stops tar, and git then dies of
  // SIGPIPE with nothing to say), so every failed side is named with its own stderr.
  const failed = [
    { side: "git", code: archiveCode, stderr: archiveStderr },
    { side: "tar", code: tarCode, stderr: tarStderr },
  ].filter((entry) => entry.code !== 0);
  if (failed.length === 0) return;
  const exits = failed.map((entry) => `${entry.side} exit ${entry.code}`).join(", ");
  const detail = failed.map((entry) => entry.stderr.trim()).filter(Boolean).join(" | ").slice(0, 300);
  throw new Error(`git archive ${sha.slice(0, 8)} failed (${exits}): ${detail}`);
}
