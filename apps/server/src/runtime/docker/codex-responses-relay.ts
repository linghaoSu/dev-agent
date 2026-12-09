import { once } from "node:events";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tokensEqual } from "../../http/operator-auth.ts";
import type { CopilotResponsesPath } from "../../provider-config.ts";

type ResponsesTarget = { kind: "api-key"; credentialId: string } | { kind: "copilot"; path: CopilotResponsesPath };

export async function startCodexResponsesRelay(input: {
  root: string;
  port: number;
  target: ResponsesTarget;
  token: string;
  upstreamToken?: string;
  signal?: AbortSignal;
  onGatewayResponse?(status: number): void;
  stillCurrent(): Promise<boolean>;
}) {
  // The workspace root is visible to the local Docker daemon. No task mounts this parent.
  const directory = await mkdtemp(path.join(input.root, ".responses-"));
  const socketPath = path.join(directory, "r");
  const route = input.target.kind === "copilot" ? `/proxy/copilot${input.target.path}`
    : `/proxy/openai/${encodeURIComponent(input.target.credentialId)}/v1/responses`;
  let closed = false;
  async function forward(incoming: IncomingMessage, reply: ServerResponse) {
    if (incoming.url !== "/v1/responses") { reply.writeHead(404).end(); return; }
    if (incoming.method !== "POST") { reply.writeHead(405).end(); return; }
    if (!tokensEqual(incoming.headers.authorization ?? "", `Bearer ${input.token}`) ||
        closed || !await input.stillCurrent() || closed) {
      reply.writeHead(401).end();
      return;
    }
    if (reply.destroyed) return;
    const upstream = request({
      hostname: "127.0.0.1", port: input.port, path: route, method: "POST", agent: false, signal: input.signal,
      headers: {
        authorization: `Bearer ${input.upstreamToken ?? input.token}`,
        "content-type": incoming.headers["content-type"] ?? "application/json",
        accept: incoming.headers.accept ?? "text/event-stream",
      },
    }, response => {
      const status = response.statusCode ?? 502;
      input.onGatewayResponse?.(status);
      const retryAfter = response.headers["retry-after"];
      const retryAfterMs = response.headers["retry-after-ms"];
      reply.writeHead(status, {
        "content-type": response.headers["content-type"] ?? "application/json",
        "cache-control": "no-store",
        ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
        ...(retryAfterMs === undefined ? {} : { "retry-after-ms": retryAfterMs }),
      });
      response.on("error", () => reply.destroy());
      response.pipe(reply);
    });
    upstream.on("error", () => {
      if (reply.headersSent) reply.destroy();
      else reply.writeHead(502).end();
    });
    incoming.on("error", () => upstream.destroy());
    reply.once("close", () => upstream.destroy());
    incoming.pipe(upstream);
  }
  const server = createServer({ requestTimeout: 120_000, headersTimeout: 10_000 }, (incoming, reply) => {
    void forward(incoming, reply).catch(() => reply.writeHead(503).end());
  });
  server.maxConnections = 8;
  server.on("upgrade", (incoming, client) => {
    const status = incoming.method === "GET" && incoming.url === "/v1/responses" ? "426 Upgrade Required" : "404 Not Found";
    client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    const done = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await done;
    await rm(directory, { recursive: true, force: true });
  };
  try {
    if (Buffer.byteLength(socketPath) >= 108 || socketPath.includes(",")) throw new Error("Invalid Codex Responses socket path");
    await once(server.listen(socketPath), "listening");
    return { socketPath, close };
  } catch (error) {
    await close();
    throw error;
  }
}
