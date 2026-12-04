import { createInterface } from "node:readline";

let sequence = 0;
for await (const line of createInterface({ input: process.stdin })) {
  if (line === "end") {
    console.log("FIXTURE_DONE");
    break;
  }
  console.log(`FIXTURE_REPLY ${process.pid} ${++sequence} ${line}`);
}
