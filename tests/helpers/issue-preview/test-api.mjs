import { createServer } from "node:http";
import assert from "node:assert/strict";

export function preview(prompt) {
  assert(prompt.includes("http://93.184.216.34:8080 -> http://127.0.0.1:18441"));
  assert(prompt.includes("https://172.16.246.71:31212 -> http://127.0.0.1:18442"));
  assert(prompt.includes("https://93.184.216.34:8443 -> http://127.0.0.1:18443"));
  return createServer(async (req, res) => {
    const proxy = req.url.startsWith("/apis/") ? "18442" : req.url.startsWith("/docs/") ? "18441" : req.url.startsWith("/cert/") ? "18443" : null;
    if (proxy) {
      const reply = await fetch("http://127.0.0.1:" + proxy + req.url.slice(5));
      return res.writeHead(reply.status).end(await reply.text());
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<h1>Pending</h1>
      <script>
      (async () => {
        const get = url => fetch(url).then(r => r.text());
        const privateApi = await get("https://172.16.246.71:31212/direct?q=1");
        const publicApi = await get("http://93.184.216.34:8080/direct?q=2");
        const apis = await get("/apis/proxied?q=3");
        const docs = await get("/docs/proxied?q=4");
        const untrusted = await fetch("https://93.184.216.34:8443/untrusted").then(() => false, () => true);
        const proxyTls = await fetch("/cert/untrusted");
        const wrongPort = await fetch("https://172.16.246.71:31213/denied").then(() => false, () => true);
        const denied = await fetch("/apis/revoked");
        if (privateApi === "/direct?q=1" && publicApi === "/direct?q=2" &&
          apis === "/proxied?q=3" && docs === "/proxied?q=4" && untrusted && proxyTls.status === 502 && wrongPort && denied.status === 502) {
          document.querySelector("h1").textContent = "offline-installed";
        }
      })();
      </script>`);
  });
}
