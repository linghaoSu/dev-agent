import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { validTestCidr } from "../apps/server/src/project-test-ip.ts";
import { parseTestEgressOrigins } from "../apps/server/src/project-test-egress.ts";
import { resolveTestIpRequest, sendTestIpRequest } from "../apps/server/src/runtime/substrate/test-ip-transport.ts";

const host = "192.168.247.23";
const address = "https://" + host + ":8443";
const policy = { origins: ["http://*.qa.example:*", address], reserved: ["192.168.247.1"], cidrs: ["192.168.247.0/24"] };
const policyDigest = createHash("sha256").update(JSON.stringify(policy.origins)).digest("hex");
const body = Buffer.from('{"demo":true}').toString("base64");
const input = { policyDigest, index: 1, nonce: randomUUID(), method: "POST", path: "/api?q=1", body,
  headers: { "content-type": "application/json", authorization: "Bearer synthetic" } };

it("intersects canonical private ranges with exact origins and infrastructure exclusions", () => {
  for (const value of ["10.0.0.0/8", "172.16.0.0/12", host + "/32"]) expect(validTestCidr(value)).toBe(true);
  for (const value of ["0.0.0.0/0", "10.0.0.0/7", "169.254.0.0/16", "100.64.0.0/10", "127.0.0.1/32",
    "172.16.0.0/11", "192.168.0.0/15", host + "/24", host, host + "/32\n"]) expect(validTestCidr(value)).toBe(false);
  const check = (origin: string) => parseTestEgressOrigins([origin], policy.reserved, policy.cidrs);
  expect(check(address)).toEqual([address]);
  expect(check("http://" + host)).toEqual(["http://" + host]);
  expect(parseTestEgressOrigins([address])).toEqual([address]);
  expect(parseTestEgressOrigins([address], [], [])).toBeUndefined();
  for (const target of ["192.168.247.0", "192.168.247.255", "192.168.247.1", "192.168.246.23",
    "169.254.169.254", "0xc0a8f717", host + ":*", "*." + host]) expect(check("https://" + target)).toBeUndefined();
  expect(parseTestEgressOrigins([address], [host + ".nip.io"], policy.cidrs)).toBeUndefined();
});

it("admits exact private and public origins without a deployment list, never a wildcard or a protected target", () => {
  for (const origin of ["https://172.16.246.71:31212", "http://93.184.216.34:8080", "https://10.42.2.25"]) {
    const origins = [origin];
    const request = { ...input, index: 0, policyDigest: createHash("sha256").update(JSON.stringify(origins)).digest("hex") };
    expect(resolveTestIpRequest(request, { origins, reserved: [] })?.url.origin).toBe(origin);
    expect(resolveTestIpRequest(request, { ...policy, origins })).toBeUndefined();
    expect(parseTestEgressOrigins(origins, [new URL(origin).hostname])).toBeUndefined();
  }
  for (const target of ["0.0.0.0", "127.1.2.3", "100.100.100.200", "169.254.169.254", "168.63.129.16",
    "192.0.2.15", "224.0.0.1", "255.255.255.255", "192.168.247.24:*", "*.192.168.247.24"]) {
    expect(parseTestEgressOrigins(["http://" + target])).toBeUndefined();
  }
});

it("only accepts the digest and fixed index of an approved IP request", () => {
  expect(resolveTestIpRequest(input, policy)?.url.origin).toBe(address);
  expect(resolveTestIpRequest(input, { ...policy, origins: [address] })).toBeUndefined();
  expect(resolveTestIpRequest(input, { ...policy, cidrs: [] })).toBeUndefined();
  for (const change of [{ index: 0 }, { index: 2 }, { method: "CONNECT" }, { method: "GET" },
    { url: address }, { path: "//different.invalid" }, { path: "/../test" }, { path: "/\\test" },
    { headers: { host: "bad" } }, { headers: { cookie: "x" } }, { headers: { upgrade: "websocket" } },
    { headers: { "proxy-authorization": "bad" } }, { headers: { authorization: "Bearer x\r\nBad: x" } },
    { body: Buffer.alloc(512 * 1024 + 1).toString("base64") }]) {
    expect(resolveTestIpRequest({ ...input, ...change }, policy)).toBeUndefined();
  }
});

it("uses one numeric TLS socket without redirects, retries, cookies or proxy headers", async () => {
  const call = resolveTestIpRequest(input, policy)!;
  let statusCode = 201;
  let size = 3;
  const dial = vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, receive: (res: Readable) => void) => {
    expect(options).toMatchObject({ hostname: host, port: 8443, method: "POST", path: "/api?q=1", agent: false,
      rejectUnauthorized: false, headers: { "accept-encoding": "identity" } });
    const req = Object.assign(new EventEmitter(), { end(value: Buffer) {
      expect(value.toString("base64")).toBe(body);
      receive(Object.assign(Readable.from([Buffer.alloc(size)]), { statusCode, headers: { "set-cookie": "x", etag: "ok" } }));
    } });
    return req;
  }) as unknown as typeof https.request);
  const plain = vi.spyOn(http, "request").mockImplementation(() => { throw new Error("Unexpected downgrade"); });
  try {
    const signal = new AbortController().signal;
    expect(await sendTestIpRequest(call, signal)).toEqual({ status: 201, headers: { etag: "ok" }, body: "AAAA" });
    statusCode = 302;
    await expect(sendTestIpRequest(call, signal)).rejects.toThrow("Invalid test response");
    statusCode = 200;
    size = 2 * 1024 * 1024 + 1;
    await expect(sendTestIpRequest(call, signal)).rejects.toThrow("too large");
    await expect(sendTestIpRequest(call, AbortSignal.abort())).rejects.toThrow();
    expect(dial).toHaveBeenCalledTimes(3);
    expect(plain).not.toHaveBeenCalled();
  } finally { dial.mockRestore(); plain.mockRestore(); }
});

it("allows test certificates only on approved private IP sockets and still rejects the same certificate for public IPs", async () => {
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "test-ip-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: dir, stdio: "ignore" });
    let received = 0;
    const server = https.createServer({ key: await readFile(join(dir, "key.pem")), cert: await readFile(join(dir, "cert.pem")) },
      (_req, res) => { received++; res.end("test"); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const original = https.request.bind(https);
    const dial = vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, receive: (r: http.IncomingMessage) => void) => {
      const peer = server.address();
      if (!peer || typeof peer === "string") throw new Error("No TLS fixture");
      expect(options.agent).toBe(false);
      expect(options.port).toBe(8443);
      // Keep all TLS options from the actual policy decision. Only replace the network endpoint.
      return original({ ...options, hostname: "127.0.0.1", port: peer.port }, receive);
    }) as typeof https.request);
    try {
      const send = (ip: string) => {
        const origins = ["https://" + ip + ":8443"];
        const policyDigest = createHash("sha256").update(JSON.stringify(origins)).digest("hex");
        const call = resolveTestIpRequest({ ...input, index: 0, policyDigest }, { origins, reserved: [] })!;
        return sendTestIpRequest(call, new AbortController().signal);
      };
      for (const ip of ["10.42.2.25", "172.16.246.71", "172.31.246.71", host]) {
        await expect(send(ip)).resolves.toMatchObject({ status: 200 });
      }
      expect(received).toBe(4);
      for (const ip of ["172.15.246.71", "172.32.246.71", "93.184.216.34"]) {
        await expect(send(ip)).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
      }
      expect(received).toBe(4);
      expect(dial).toHaveBeenCalledTimes(7);
    } finally { dial.mockRestore(); server.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
