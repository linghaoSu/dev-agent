import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- the image's Node runner is outside the TypeScript program.
import { openPty } from "../docker/substrate-session/pty.mjs";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
const { spawn: launch } = await vi.importActual<typeof import("node:child_process")>("node:child_process");

// Give the relay a queued resize before the child initializes its real Linux PTY.
const delayedChild = `
import pty, runpy, sys, time
fork = pty.fork
def delayed_fork():
    pid, fd = fork()
    if pid == 0:
        time.sleep(0.2)
    return pid, fd
pty.fork = delayed_fork
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

it.skipIf(process.platform !== "linux").each(["docker", "substrate"])(
  "keeps the first acknowledged %s resize through PTY startup", async backend => {
    const native = backend === "substrate";
    const program = launch("python3", ["-c", delayedChild, "docker/docker-session-pty.py",
      ...(native ? ["--substrate-codex-peer"] : []), "python3", "-c",
      "import os; assert input() == 'probe'; print('GEOMETRY', *os.get_terminal_size(0))"]);
    const signal = AbortSignal.timeout(10_000);
    const closed = once(program, "close", { signal });
    const control = createInterface({ input: program.stderr });
    const receipts: string[] = [];
    control.on("line", line => receipts.push(line));
    let stdout = "";
    program.stdout.on("data", data => { stdout += data; });
    const data = Buffer.from("probe\n").toString("base64");
    const size = { cols: 137, rows: 43 };
    try {
      if (native) {
        vi.mocked(spawn).mockReturnValueOnce(program);
        const pty = openPty({ startingRevision: 0 });
        const resized = pty.resize(size.cols, size.rows);
        await expect(pty.ready).resolves.toBeUndefined();
        await expect(resized).resolves.toEqual(size);
        await expect(pty.input(1, data)).resolves.toEqual({ inputRevision: 1 });
      } else {
        program.stdin.write(JSON.stringify({ type: "resize", id: 1, ...size }) + "\n");
        await once(control, "line", { signal });
        program.stdin.write(JSON.stringify({ type: "input", id: 2, data }) + "\n");
      }
      expect((await closed)[0]).toBe(0);
      expect(receipts.map(line => JSON.parse(line))).toEqual([
        ...(native ? [{ type: "pty-ready" }] : []),
        { type: "resized", id: 1, ...size },
        ...(native ? [{ type: "input-confirmed", id: 2 }] : []),
      ]);
      expect(stdout).toContain("GEOMETRY 137 43");
    } finally {
      program.stdin.end();
      if (program.exitCode === null) program.kill();
    }
  },
);

it("rejects a failed PTY startup even if the peer sends its own readiness marker", async () => {
  const program = launch(process.execPath, ["-e", 'console.error(\'ci-agent-owned-codex {"type":"pty-ready"}\')']);
  vi.mocked(spawn).mockReturnValueOnce(program);
  const pty = openPty({ startingRevision: 0 });
  await expect(pty.ready).rejects.toThrow("exited before initialization");
});
