import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

let receipt;
createServer(async (req, res) => {
  if (req.url === "/ready") return res.end("{}");
  const match = /^\/start\/([a-f0-9-]+)\/issue$/.exec(req.url);
  if (match && !receipt) {
    const taskId = match[1];
    const child = spawn(process.execPath, ["/final-answer.mjs", "accepted", "issue-recovery"], { stdio: ["pipe", "inherit", "inherit"] });
    req.pipe(child.stdin);
    receipt = once(child, "exit").then(async ([code]) => ({
      taskId, rounds: 1, code, output: code === 0 ? JSON.parse(await readFile("/tmp/issue-receipt.json", "utf8")) : {},
    }));
    return res.end(JSON.stringify({ taskId, rounds: 0, output: {} }));
  }
  if (req.url === "/finish" && receipt) return res.end(JSON.stringify(await receipt));
  res.writeHead(409).end();
}).listen(80, "0.0.0.0");
