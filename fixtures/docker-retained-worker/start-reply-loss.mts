import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type ClientRequest } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import { createLocalDockerControlledDriver } from "../../apps/server/src/task-control-runtime.ts";

/** Forward the real Start and discard its HTTP 101 before the Worker receives it. */
export async function dropRetainedStartReply(root: string, execId: string, options: { stdin: string; signal: AbortSignal }) {
  const fixtureSocket = join(root, "lost-start.sock");
  const startPath = `/exec/${execId}/start`;
  const dropped = Promise.withResolvers<void>();
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]);
  const abort = () => dropped.reject(signal.reason);
  let caller: Duplex | undefined;
  let upstream: ClientRequest | undefined;
  let attachment: Duplex | undefined;
  const proxy = createServer((_incoming, response) => {
    response.writeHead(400).end();
    dropped.reject(new Error("The retained Start request must request an attached connection"));
  });
  proxy.on("upgrade", (incoming, downstream) => {
    downstream.on("error", dropped.reject);
    if (upstream || incoming.method !== "POST" || incoming.url !== startPath) {
      dropped.reject(new Error("Expected exactly one Start for the saved Engine Exec"));
      downstream.destroy();
      return;
    }
    caller = downstream;
    const body = JSON.stringify({ Detach: false, Tty: false });
    upstream = request({ socketPath: "/var/run/docker.sock", method: "POST", path: startPath,
      headers: { Connection: "Upgrade", Upgrade: "tcp", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      signal });
    upstream.on("error", error => {
      dropped.reject(error);
      downstream.destroy();
    });
    upstream.on("response", response => {
      response.resume();
      dropped.reject(new Error("Docker did not acknowledge the attached Start"));
      downstream.destroy();
    });
    upstream.on("upgrade", (response, socket) => {
      attachment = socket;
      socket.on("error", dropped.reject);
      if (response.statusCode !== 101) {
        dropped.reject(new Error("Docker did not acknowledge the attached Start"));
        downstream.destroy();
        return;
      }
      // Preserve the original prompt on the live Engine connection while the
      // calling driver sees a disconnect instead of the successful reply.
      socket.resume();
      socket.end(options.stdin, () => {
        dropped.resolve();
        downstream.destroy();
      });
    });
    upstream.end(body);
  });
  await once(proxy.listen(fixtureSocket), "listening");
  try {
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const driver = createLocalDockerControlledDriver(fixtureSocket);
    await Promise.all([
      assert.rejects(driver.runAttachedOutput(execId, { ...options, signal }, () => assert.fail("The Worker received output after the discarded Start reply"))),
      dropped.promise,
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
    caller?.destroy();
    attachment?.destroy();
    upstream?.destroy();
    proxy.close();
  }
}
