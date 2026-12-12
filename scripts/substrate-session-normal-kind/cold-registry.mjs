import { createServer, request } from "node:http";

const blob = process.env.COLD_SESSION_BLOB;
if (!/^sha256:[a-f0-9]{64}$/u.test(blob ?? "")) throw new Error("Expected one exact registry blob digest");
const target = '/v2/ci-agent-normal-session/blobs/' + blob;
let delayed = false;

createServer((incoming, outgoing) => {
  if (incoming.method === "GET" && incoming.url === "/proof/ready") {
    outgoing.writeHead(204).end();
    return;
  }
  if (!["GET", "HEAD"].includes(incoming.method) || !incoming.url?.startsWith("/v2/")) {
    outgoing.writeHead(405).end();
    return;
  }
  const forward = () => {
    const upstream = request({
      hostname: "kind-registry", port: 5000, method: incoming.method, path: incoming.url,
      headers: { accept: incoming.headers.accept ?? "*/*" },
    }, response => {
      if (incoming.url === target && incoming.method === "GET" && response.statusCode === 200) {
        console.log("cold-session-blob-served");
      }
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.once("error", () => outgoing.destroy());
    outgoing.once("close", () => upstream.destroy());
    upstream.end();
  };
  if (incoming.method === "GET" && incoming.url === target && !delayed) {
    delayed = true;
    console.log("cold-session-blob-initial-wait");
    const timer = setTimeout(forward, 32_000);
    outgoing.once("close", () => {
      clearTimeout(timer);
      if (!outgoing.headersSent) console.log("cold-session-blob-initial-canceled");
    });
    return;
  }
  forward();
}).listen(5000, "0.0.0.0");
