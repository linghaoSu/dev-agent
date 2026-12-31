import { once } from "node:events";
import { constants } from "node:fs";
import { chmod, open } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { basename, dirname } from "node:path";

export const projectToolLimit = 48 * 1024 * 1024;

export function projectToolDisconnect(response: ServerResponse) {
  const controller = new AbortController();
  response.once("close", () => {
    if (!response.writableFinished) controller.abort(new DOMException("Project tool connection closed", "NetworkError"));
  });
  return controller.signal;
}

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
    const disconnected = projectToolDisconnect(res);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const result = await send(JSON.parse(Buffer.concat(chunks).toString("utf8")),
        AbortSignal.any([disconnected, AbortSignal.timeout(285_000)]));
      const body = result && JSON.stringify(result);
      if (typeof body !== "string" || Buffer.byteLength(body) > projectToolLimit) throw new Error();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
    } catch {
      res.writeHead(503).end();
    } finally {
      busy = false;
    }
  });
  // Use the same short Linux bind path as the task browser for deep workspace roots.
  const dir = process.platform === "linux" && Buffer.byteLength(path) >= 108
    ? await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
  const bindPath = dir ? "/proc/self/fd/" + dir.fd + "/" + basename(path) : path;
  const close = async () => {
    const done = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await done;
    await dir?.close();
  };
  try {
    server.listen(bindPath);
    await once(server, "listening");
    await chmod(bindPath, 0o666);
    return close;
  } catch (err) {
    await close();
    throw err;
  }
}
