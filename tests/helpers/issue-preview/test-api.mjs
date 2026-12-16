import { createServer } from "node:http";
import assert from "node:assert/strict";

export function preview(prompt) {
  assert(prompt.includes("http://192.168.223.44:8111 -> http://127.0.0.1:18441"));
  return createServer(async (req, res) => {
    if (req.url.startsWith("/apis/")) {
      const reply = await fetch("http://127.0.0.1:18441" + req.url.slice(5));
      return res.writeHead(reply.status).end(await reply.text());
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<h1>Pending</h1>
      <script>
      (async () => {
        const direct = await fetch("http://192.168.223.44:8111/direct?q=1").then(r => r.text());
        const proxied = await fetch("/apis/proxied?q=2").then(r => r.text());
        const denied = await fetch("/apis/revoked");
        if (direct === "/direct?q=1" && proxied === "/proxied?q=2" && denied.status === 502) {
          document.querySelector("h1").textContent = "offline-installed";
        }
      })();
      </script>`);
  });
}
