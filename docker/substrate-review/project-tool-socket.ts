import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer } from "node:http";

export const projectToolLimit = 48 * 1024 * 1024;

/** One per-task Unix endpoint. Caller supplies the trusted task binding, never a client-supplied ID. */
export async function serveProjectTools(path: string, send: (body: unknown, signal: AbortSignal) => Promise<unknown>) {
  let busy = false;
  const server = createServer({ requestTimeout: 30_000 }, async (req, res) => {
    if (busy || req.method !== "POST" || req.url !== "/" || req.headers["content-type"] !== "application/json" ||
        !req.headers["content-length"] || Number(req.headers["content-length"]) > projectToolLimit) {
      res.writeHead(busy ? 409 : 400, { connection: "close" }).end();
      return;
    }
    busy = true;
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const result = await send(JSON.parse(Buffer.concat(chunks).toString("utf8")),
        AbortSignal.any([controller.signal, AbortSignal.timeout(285_000)]));
      const body = result && JSON.stringify(result);
      if (typeof body !== "string" || Buffer.byteLength(body) > projectToolLimit) throw new Error();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
    } catch {
      res.writeHead(503).end();
    } finally {
      busy = false;
    }
  });
  server.listen(path);
  await once(server, "listening");
  try {
    await chmod(path, 0o666);
  } catch (err) {
    server.close();
    throw err;
  }
  return () => {
    server.close();
    server.closeAllConnections();
  };
}
