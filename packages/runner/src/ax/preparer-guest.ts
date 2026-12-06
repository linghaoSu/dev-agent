import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:https";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateAxTaskRef, type AxTaskRef } from "./client.ts";
import { AxGuestClient } from "./guest.ts";

export const AX_REFERENCE_PREPARER_PORT = 18081;

export interface AxPreparerRouterOptions {
  address: string;
  certFile: string;
  keyFile: string;
  caFile?: string;
  authority?: string;
  rpcTimeoutMs?: number;
}

/** Use the router's mTLS CONNECT listener for one Actor's writable preparation port. */
export async function withAxPreparerGuest<T>(
  options: AxPreparerRouterOptions,
  actor: AxTaskRef,
  useGuest: (guest: AxGuestClient) => Promise<T>,
): Promise<T> {
  validateAxTaskRef(actor);
  const router = new URL(`https://${options.address}`);
  const timeout = options.rpcTimeoutMs ?? 10_000;
  if (router.username || router.password || router.pathname !== "/" || router.search || router.hash ||
      !Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error("Invalid AX preparer router address or timeout");
  }
  if (options.authority !== undefined && !/^[A-Za-z0-9_.-]+$/.test(options.authority)) {
    throw new Error("AX preparer TLS authority must be a hostname");
  }
  const tls = {
    cert: readFileSync(options.certFile), key: readFileSync(options.keyFile),
    ca: options.caFile ? readFileSync(options.caFile) : undefined,
    servername: options.authority ?? router.hostname,
  };
  const destination = `${actor.name}:${AX_REFERENCE_PREPARER_PORT}`;
  const actorRoute = `${actor.atespace}/${actor.name}`;

  // The existing Guest client speaks gRPC over a private Unix socket. Only
  // the outer CONNECT hop carries TLS and the fixed preparer route.
  const directory = await mkdtemp(path.join(tmpdir(), "ax-prep-"));
  const socketPath = path.join(directory, "g");
  const sockets = new Set<Socket>();
  const server = createServer(local => {
    sockets.add(local);
    local.once("error", () => local.destroy());
    const tunnel = request(router, {
      ...tls, agent: false, method: "CONNECT", path: destination,
      headers: { host: destination, "ate-target-actor": actorRoute },
      timeout,
    });
    local.once("close", () => {
      sockets.delete(local);
      tunnel.destroy();
    });
    tunnel.once("timeout", () => tunnel.destroy());
    tunnel.once("error", () => local.destroy());
    tunnel.once("connect", (response, remote, head) => {
      if (response.statusCode !== 200 || local.destroyed) {
        remote.destroy();
        local.destroy();
        return;
      }
      remote.setTimeout(0);
      remote.once("error", () => local.destroy());
      remote.once("close", () => local.destroy());
      local.once("close", () => remote.destroy());
      if (head.length) local.write(head);
      local.pipe(remote).pipe(local);
    });
    tunnel.end();
  });
  let guest: AxGuestClient | undefined;
  try {
    server.listen(socketPath);
    await once(server, "listening");
    guest = new AxGuestClient({ address: `unix:${socketPath}`, insecure: true, rpcTimeoutMs: timeout });
    return await useGuest(guest);
  } finally {
    guest?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}
