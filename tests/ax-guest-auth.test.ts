// A real mTLS gRPC channel rejects anonymous and untrusted AX Guest clients.
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import * as grpc from "@grpc/grpc-js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AxClient, axChannelSettings } from "../packages/runner/src/ax/client.ts";
import { AxGuestClient, loadAxGuestServiceDefinition } from "../packages/runner/src/ax/guest.ts";
import { AX_REFERENCE_PREPARER_PORT, withAxPreparerGuest } from "../packages/runner/src/ax/preparer-guest.ts";

import { createAxMtlsFixture } from "./helpers/ax-mtls-fixture.ts";

let certificates: ReturnType<typeof createAxMtlsFixture>;
beforeAll(() => { certificates = createAxMtlsFixture(); });
afterAll(() => { certificates?.close(); });
const fixture = (name: string) => certificates.file(name);
const task = { atespace: "ci-agent", name: "ci-agent-victim" };

describe("AX Guest channel client identity", () => {
  let server: grpc.Server;
  let port: number;
  const getProcess = vi.fn();

  async function listen(requireClientCertificate: boolean, tls = true): Promise<void> {
    server = new grpc.Server();
    server.addService(loadAxGuestServiceDefinition(), {
      GetProcess: (call: grpc.ServerUnaryCall<{ processId: string }, unknown>, done: grpc.sendUnaryData<unknown>) => {
        getProcess(String(call.metadata.get("ate-target-actor")[0]), call.request.processId);
        done(null, { processId: call.request.processId, state: "PROCESS_STATE_RUNNING", exitCode: 0 });
      },
    });
    const credentials = tls ? grpc.ServerCredentials.createSsl(readFileSync(fixture("ca.crt")),
      [{ cert_chain: readFileSync(fixture("server.crt")), private_key: readFileSync(fixture("server.key")) }], requireClientCertificate) : grpc.ServerCredentials.createInsecure();
    port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", credentials, (error, value) => error ? reject(error) : resolve(value)));
  }

  const guest = (options: Partial<ConstructorParameters<typeof AxGuestClient>[0]>) =>
    new AxGuestClient({ address: `127.0.0.1:${port}`, rpcTimeoutMs: 3_000, caFile: fixture("ca.crt"), authority: "ax-router.test", ...options });

  // The TLS layer refuses the call; the exact status depends on whether the
  // alert arrives during or just after the handshake (TLS 1.3), never OK.
  async function expectRefused(call: Promise<unknown>): Promise<void> {
    const error = await call.then(() => undefined, (reason: unknown) => reason);
    expect(error).toMatchObject({ code: expect.any(Number) });
    expect((error as { code: number }).code).not.toBe(grpc.status.OK);
  }

  beforeEach(() => { getProcess.mockReset(); });
  afterEach(() => { server?.forceShutdown(); });

  it("cannot reach a sandbox through an mTLS router without a client certificate", async () => {
    await listen(true);
    const anonymous = guest({});
    try {
      await expectRefused(anonymous.getProcess(task, "process-1"));
      expect(getProcess).not.toHaveBeenCalled();
    } finally { anonymous.close(); }
  });

  it("cannot reach a sandbox with a certificate from another CA", async () => {
    await listen(true);
    const rogue = guest({ certFile: fixture("rogue.crt"), keyFile: fixture("rogue.key") });
    try {
      await expectRefused(rogue.getProcess(task, "process-1"));
      expect(getProcess).not.toHaveBeenCalled();
    } finally { rogue.close(); }
  });

  it("presents the configured client certificate and still routes by the task header", async () => {
    await listen(true);
    const authorized = guest({ certFile: fixture("client.crt"), keyFile: fixture("client.key") });
    try {
      await expect(authorized.getProcess(task, "process-1")).resolves.toMatchObject({ processId: "process-1" });
      expect(getProcess).toHaveBeenCalledWith("ci-agent/ci-agent-victim", "process-1");
    } finally { authorized.close(); }
  });

  it("routes preparer gRPC through the verified TLS CONNECT hop", async () => {
    await listen(false, false);
    const router = createServer({
      ca: readFileSync(fixture("ca.crt")), cert: readFileSync(fixture("server.crt")),
      key: readFileSync(fixture("server.key")), requestCert: true, rejectUnauthorized: true,
    });
    const route = vi.fn();
    router.on("connect", (request, client, head) => {
      route(request.url, request.headers["ate-target-actor"], (client as TLSSocket).authorized);
      const backend = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) backend.write(head);
        client.pipe(backend).pipe(client);
      });
      backend.once("error", () => client.destroy());
      client.once("error", () => backend.destroy());
      client.once("close", () => backend.destroy());
      backend.once("close", () => client.destroy());
    });
    router.listen(0, "127.0.0.1");
    await once(router, "listening");
    try {
      await expect(withAxPreparerGuest({
        address: `127.0.0.1:${(router.address() as AddressInfo).port}`, authority: "ax-router.test",
        caFile: fixture("ca.crt"), certFile: fixture("client.crt"), keyFile: fixture("client.key"), rpcTimeoutMs: 3_000,
      }, task, client => client.getProcess(task, "prepare-1"))).resolves.toMatchObject({ processId: "prepare-1" });
      expect(route).toHaveBeenCalledOnce();
      expect(route).toHaveBeenCalledWith(`ci-agent-victim:${AX_REFERENCE_PREPARER_PORT}`, "ci-agent/ci-agent-victim", true);
      expect(getProcess).toHaveBeenCalledOnce();
      expect(getProcess).toHaveBeenCalledWith("ci-agent/ci-agent-victim", "prepare-1");
    } finally {
      await new Promise<void>(resolve => router.close(() => resolve()));
    }
  });

  it("uses the same identity settings for the control-plane client", () => {
    for (const options of [{}, { caFile: fixture("ca.crt") }, { certFile: fixture("client.crt"), keyFile: fixture("client.key"), authority: "ax.test" }]) {
      expect(() => new AxClient({ address: "127.0.0.1:1", ...options }).close()).not.toThrow();
    }
    expect(() => new AxClient({ address: "127.0.0.1:1", certFile: fixture("client.crt") })).toThrow(/together/);
  });

  it("refuses contradictory settings before opening any channel", () => {
    expect(() => axChannelSettings({ address: "x:1", insecure: true, certFile: fixture("client.crt"), keyFile: fixture("client.key") }))
      .toThrow(/plaintext channel cannot use TLS identity/);
    expect(() => axChannelSettings({ address: "x:1", insecure: true, caFile: fixture("ca.crt") })).toThrow(/plaintext/);
    expect(() => axChannelSettings({ address: "x:1", certFile: fixture("client.crt") })).toThrow(/together/);
    expect(() => axChannelSettings({ address: "x:1", keyFile: fixture("client.key") })).toThrow(/together/);
    expect(() => axChannelSettings({ address: "x:1", authority: "bad host" })).toThrow(/hostname/);
    expect(() => axChannelSettings({ address: "x:1", certFile: "/missing/client.crt", keyFile: "/missing/client.key" })).toThrow();
    expect(axChannelSettings({ address: "x:1", insecure: true }).channelOptions).toBeUndefined();
    expect(axChannelSettings({ address: "x:1", authority: "ax-router.test" }).channelOptions)
      .toEqual({ "grpc.ssl_target_name_override": "ax-router.test", "grpc.default_authority": "ax-router.test" });
  });
});
