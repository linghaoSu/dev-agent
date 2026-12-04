#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const cwd = process.cwd();
const head = execFileSync("git", ["-c", `safe.directory=${cwd}`, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const receipt = { head, pid: process.pid, content: readFileSync("tracked.txt", "utf8") };
if (process.send) process.send(receipt);
else console.log(`LIFECYCLE_RUNNING ${JSON.stringify(receipt)}`);
setInterval(() => {}, 1000);
