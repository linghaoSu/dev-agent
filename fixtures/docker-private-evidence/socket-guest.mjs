import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as openRequest } from "node:http";
import { networkInterfaces } from "node:os";

assert(Object.values(networkInterfaces()).flat().every(address => address.internal));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString();
const newline = input.indexOf("\n");
const bearer = input.slice(0, newline);
assert(newline > 0 && /^dq1\.[A-Za-z0-9_-]{43}$/.test(bearer), "Missing private relay bearer");
await mkdir(process.env.CODEX_HOME, { recursive: true, mode: 0o700 });
await writeFile(`${process.env.CODEX_HOME}/auth.json`, JSON.stringify({ OPENAI_API_KEY: bearer }), { mode: 0o600 });

const relay = createServer((request, response) => {
  const outbound = openRequest({
    socketPath: "/fixture/private-responses.sock", path: request.url, method: request.method,
    headers: { authorization: request.headers.authorization ?? "", "content-type": request.headers["content-type"] ?? "" },
  }, upstream => {
    process.stderr.write(`socket-fixture ${request.url === "/v1/responses" ? "responses" : "other"}=${upstream.statusCode ?? 502}\n`);
    response.writeHead(upstream.statusCode ?? 502, {
      "Content-Type": upstream.headers["content-type"] ?? "application/json",
      "Cache-Control": "no-store",
    });
    upstream.on("error", () => response.destroy());
    upstream.pipe(response);
  });
  outbound.on("error", error => {
    process.stderr.write(`socket-fixture transport=${/^[A-Z_]+$/.test(error.code ?? "") ? error.code : "unknown"}\n`);
    response.destroy();
  });
  response.once("close", () => outbound.destroy());
  request.pipe(outbound);
});
try {
  relay.listen(14189, "127.0.0.1");
  await once(relay, "listening");
  const denied = await fetch("http://127.0.0.1:14189/api/tasks");
  assert.equal(denied.status, 404);
  process.stderr.write("socket-fixture private_endpoint=verified\n");
  const [command, ...args] = process.argv.slice(2);
  const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
  child.stdin.end(input.slice(newline + 1));
  const [exit] = await once(child, "exit");
  process.stderr.write(`socket-fixture native_exit=${Number.isInteger(exit) ? exit : "signal"}\n`);
  process.exitCode = exit === 0 ? 0 : 1;
} finally {
  relay.closeAllConnections();
  relay.close();
}
