import { createInterface } from "node:readline";

if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Fixture requires a real PTY");
let sequence = 0;
for await (const line of createInterface({ input: process.stdin })) {
  if (line === "end") {
    console.log("FIXTURE_END_READY");
    continue;
  }
  console.log(`FIXTURE_REPLY ${process.pid} ${++sequence} ${line} ${process.stdout.columns}x${process.stdout.rows}`);
}
