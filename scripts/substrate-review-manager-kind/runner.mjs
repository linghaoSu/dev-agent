import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const [origin, peer, checkpointNotice] = process.argv.slice(1);
const output = "/run/ci-agent-output";
let status;
const firstBoot = await writeFile(`${output}/first-boot`, "started", { flag: "wx", mode: 0o400 }).then(() => true, error => {
  if (error.code !== "EEXIST") throw error;
  return false;
});
async function respond(request, response) {
  const token = (await readFile("/run/ci-agent-control/token", "utf8")).trim();
  if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(403).end();
  if (request.url === "/healthz") {
    if (!firstBoot) return response.writeHead(204).end();
    // Leave the first management process waiting until the driver suspends the Actor.
    await fetch(checkpointNotice, { method: "PATCH", signal: AbortSignal.timeout(5000) });
    return response.writeHead(503).end();
  }
  const runId = /^\/runs\/([\w-]+)$/.exec(request.url)?.[1];
  if (!runId) return response.writeHead(404).end();
  if (request.method === "GET" && status?.runId === runId) {
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(status));
  }
  if (request.method === "DELETE") return response.writeHead(202).end();
  if (request.method !== "PUT" || status) return response.writeHead(409).end();

  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const { prompt, targetSha } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const binding = { runId, targetSha, promptDigest: createHash("sha256").update(prompt).digest("hex") };
  status = { ...binding, state: "running" };
  response.writeHead(202).end();
  let result;
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      ["--input-type=module", "-e", peer, origin, runId, targetSha], {
        uid: 1000, gid: 1000, timeout: 60_000, env: { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS },
      });
    await mkdir(`${output}/answer`, { recursive: true, mode: 0o755 });
    await writeFile(`${output}/answer/final.txt`, JSON.stringify({ changeSummary: stdout.trim(), comments: [] }));
    result = { ...binding, state: "exited", exitCode: 0 };
  } catch (error) {
    // This fixture only processes generated inputs and never prints authentication data.
    console.error("Synthetic peer failed", error.code ?? error.name, error.stderr ?? "");
    result = { ...binding, state: "failed", exitCode: 1 };
  }
  await writeFile(`${output}/result.json`, JSON.stringify(result));
  status = result;
}

createServer((request, response) => {
  void respond(request, response).catch(() => {
    if (!response.headersSent) response.writeHead(503);
    response.end();
  });
}).listen(8091, "127.0.0.1");
