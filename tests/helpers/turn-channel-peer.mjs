import { spawnSync } from "node:child_process";
import { readlinkSync, readFileSync } from "node:fs";
import { serveTurns, peerChildStdio } from "../../docker/substrate-session/turn-channel.mjs";

const socket = readlinkSync("/proc/self/fd/3");
if (!/^socket:\[\d+\]$/.test(socket)) process.exit(11);
const flags = /^flags:\s+(\d+)$/m.exec(readFileSync("/proc/self/fdinfo/3", "utf8"));
if (!flags || !(parseInt(flags[1], 8) & 0o2000000)) process.exit(14);
// Native app-server and TUI must not inherit the private descriptor even
// when the Python exec handed it to this trusted relay as inheritable.
for (const mode of ["ignore", "inherit"]) {
  const check = spawnSync(process.execPath, ["-e", `
    const fs = require("node:fs");
    for (const fd of fs.readdirSync("/proc/self/fd")) {
      try {
        if (fs.readlinkSync("/proc/self/fd/" + fd) === process.argv[1]) process.exit(12);
      } catch {}
    }
  `, socket], { stdio: peerChildStdio(mode, true) });
  if (check.status !== 0) process.exit(13);
}
let count = 0;
const turnId = "01234567-89ab-cdef-9087-654321abcdef";
const close = serveTurns({
  async readLatestCompletedTurn(signal, expected) {
    count++;
    if (count === 2) {
      process.stdout.write("PENDING\n");
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      process.stdout.write("CANCELLED\n");
    }
    if (expected && expected !== turnId) return;
    return {
      turnId, threadId: "88888888-2222-3333-4444-555555555555",
      preview: { text: "synthetic-private-input", answer: "synthetic-private-answer", extra: "private-diagnostic" },
      hidden: "tool-output",
    };
  },
});
process.stdout.write("READY\n");
process.stdin.once("data", () => {
  process.stdout.write("READS=" + count + "\n");
  close();
  process.exit(0);
});
