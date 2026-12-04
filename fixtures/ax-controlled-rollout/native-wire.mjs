import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createConnection } from "node:net";
import { pathToFileURL } from "node:url";

const source = "/run/fixture";
const syntheticKey = "fixture-native-api-key";
const model = "gpt-5.4";
const authority = "api.openai.com:443";
const answer = "SYNTHETIC_CONTROLLED_RESULT";
function stream() {
  const item = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: answer, annotations: [] }] };
  const response = { id: "resp_fixture", object: "response", status: "completed", model, output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

export async function startNativeWire(host = "0.0.0.0") {
  let responseCount = 0;
  const wire = { connect: 0, denied: 0, tls: 0, tlsErrors: 0, requests: 0, upgrades: 0, unauthorized: 0 };
  const upstream = createTlsServer({
    key: readFileSync(`${source}/leaf.key`), cert: readFileSync(`${source}/leaf.pem`),
  }, async (request, reply) => {
    wire.requests++;
    if (request.method === "GET" && request.url === "/v1/responses") return reply.writeHead(426).end();
    if (request.method !== "POST" || request.url !== "/v1/responses") return reply.writeHead(404).end();
    if (request.headers.authorization !== `Bearer ${syntheticKey}`) {
      wire.unauthorized++;
      return reply.writeHead(401).end();
    }
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return reply.writeHead(413).end();
    }
    if (!bytes) return reply.writeHead(400).end();
    responseCount++;
    reply.writeHead(200, { "content-type": "text/event-stream" }).end(stream());
  });
  upstream.on("secureConnection", () => wire.tls++);
  upstream.on("tlsClientError", () => wire.tlsErrors++);
  upstream.on("upgrade", (_request, socket) => {
    wire.upgrades++;
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const proxy = createHttpServer((request, reply) => {
    if (request.method === "GET" && request.url === "/diagnostics") {
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(wire));
    }
    if (request.method === "GET" && request.url === "/receipt") {
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ responseCount }));
    }
    reply.writeHead(404).end();
  });
  proxy.on("connect", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    // This test proxy cannot reach an upstream destination from user input. It
    // can connect only to its own in-process HTTPS fixture on loopback.
    if (request.url !== authority) {
      wire.denied++;
      return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    wire.connect++;
    const fixture = createConnection(upstream.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) fixture.write(head);
      socket.pipe(fixture).pipe(socket);
    });
    fixture.on("error", () => socket.destroy());
    socket.on("close", () => fixture.destroy());
  });
  proxy.listen(8080, host);
  await once(proxy, "listening");
  return () => {
    proxy.closeAllConnections();
    upstream.closeAllConnections();
    proxy.close();
    upstream.close();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startNativeWire();
}
