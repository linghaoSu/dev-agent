#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const cwd = process.cwd();
const head = execFileSync("git", ["-c", `safe.directory=${cwd}`, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const [releasePath, launchedPath] = process.argv.slice(2);
if (releasePath && launchedPath) writeFileSync(launchedPath, String(process.pid), { flag: "wx" });
const receipt = { head, pid: process.pid, content: readFileSync("tracked.txt", "utf8") };
if (process.send) process.send(receipt);
else console.log(`LIFECYCLE_RUNNING ${JSON.stringify(receipt)}`);
const poll = setInterval(() => {
  if (releasePath && existsSync(releasePath)) clearInterval(poll);
}, releasePath ? 50 : 1000);
