#!/usr/local/bin/node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

const [answerPath, model, effort, mode] = process.argv.slice(2);
const addon = mode === "--addon";
const args = addon ? ["run", "--model", model] : ["-p", "--bare", "--verbose", "--output-format", "stream-json",
  "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions", "--model", model];
if (effort) args.push("--effort", effort);

const child = spawn(addon ? "/usr/local/bin/dev-agent-addon" : "/usr/local/bin/claude", args, { stdio: ["inherit", "pipe", "inherit"] });
const stopped = once(child, "close");
void stopped.catch(() => {});
const maxFrame = 2 * 1024 * 1024;
const maxAnswer = 1024 * 1024;
let lastLine = Buffer.alloc(0);
let answer, invalid = false, resultCount = 0;

function inspect(line) {
  let frame;
  try { frame = JSON.parse(line.toString("utf8")); }
  catch { invalid = true; return; }
  if (frame?.type !== "result") return;
  resultCount++;
  if (frame.subtype !== "success" || frame.is_error !== false || typeof frame.result !== "string" ||
      !frame.result.trim() || Buffer.byteLength(frame.result) > maxAnswer) {
    invalid = true;
  } else answer = frame.result;
}

async function writeAnswer(content) {
  const temporary = answerPath + "." + randomUUID();
  try {
    const file = await open(temporary, "wx", 0o640);
    try { await file.writeFile(content); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, answerPath);
  } finally { await rm(temporary, { force: true }); }
}

try {
  for await (const chunk of child.stdout) {
    if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
    if (invalid) continue;
    const combined = Buffer.concat([lastLine, chunk]);
    let start = 0;
    for (let end = combined.indexOf(10); end !== -1; end = combined.indexOf(10, start)) {
      if (end - start > maxFrame) invalid = true;
      else if (end > start) inspect(combined.subarray(start, end));
      start = end + 1;
      if (invalid) break;
    }
    if (combined.length - start > maxFrame) invalid = true;
    lastLine = invalid ? Buffer.alloc(0) : combined.subarray(start);
  }
  if (lastLine.length) inspect(lastLine);
  const [code, signal] = await stopped;
  if (signal) process.kill(process.pid, signal);
  else if (code !== 0) process.exitCode = code;
  else if (!invalid && resultCount === 1 && answer) await writeAnswer(answer);
  else throw new Error("Claude result was not confirmed");
} catch {
  child.kill("SIGTERM");
  await stopped.catch(() => {});
  console.error("Claude review did not provide a verified answer");
  process.exitCode = 1;
}
