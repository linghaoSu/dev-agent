import path from "node:path";
import type { AxSessionCheckpoint } from "../../apps/server/src/runtime/ax/session/runtime.ts";
import type { AxSessionTerminalState } from "../../apps/server/src/runtime/ax/session/terminal-state.ts";

/** Public synthetic metadata only; never supplies production native authority. */
export function syntheticAxSessionTerminal(cp: AxSessionCheckpoint): AxSessionTerminalState {
  const stat = { dev: "1", ino: "2", rdev: "0", mode: "33261", size: "100", mtimeNs: "10", ctimeNs: "10" };
  const member = (pid: number, ppid: number, executable: string, cwd: string) => ({ pid, ppid: String(ppid), startTicks: String(pid), pgrp: "2", session: "2", ttyNr: "42",
    executable, executableStat: stat, cwd, namespaces: { pid: "pid:[3]", mnt: "mnt:[4]", user: "user:[5]" } });
  const command = ["node", "/opt/ci-agent/ax-execute.mjs", cp.execution.requestPath, cp.execution.directory, cp.execution.requestHash];
  const anchor = member(123, 1, "/usr/local/bin/node", path.posix.dirname(cp.execution.requestPath));
  const native = member(125, 124, "/pnpm/global/5/fixture/vendor/x86_64-unknown-linux-musl/bin/codex", "/workspace/repository");
  return { version: 1, image: cp.sandboxImage!, manifestHash: "c".repeat(64), processId: cp.processId!, binding: {
    version: 1, scope: { wrapperPid: 123, command, cwd: "/workspace/repository" }, bootId: "12345678-1234-1234-1234-123456789abc",
    chain: [anchor, member(124, 123, "/usr/bin/script", "/workspace/repository"), native], native,
    tty: { target: "/dev/pts/1", dev: "1", ino: "9", rdev: "42", mode: "8592" },
  } };
}
