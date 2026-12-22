import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { plannotatorChannel, plannotatorTemplate } from "../apps/server/src/runtime/substrate/plannotator-channel.ts";

const https = vi.hoisted(() => vi.fn());
vi.mock("node:https", async source => ({ ...await source<typeof import("node:https")>(), request: https }));

const markdown = "验证隔离";
const planHash = createHash("sha256").update(markdown).digest("hex");
const scope = { atespace: "pool", actorName: "editor", actorUid: randomUUID(), artifactId: randomUUID(), planHash };
const endpoint = { origin: "https://router.example", tls: { ca: Buffer.alloc(0), cert: Buffer.alloc(0), key: Buffer.alloc(0) } };

function fixture(sequence: number[], mismatch?: string, size = 0) {
  const packets: object[] = [];
  https.mockReset().mockImplementation((_url, _options, receive) => {
    const req = new EventEmitter();
    return Object.assign(req, { end(raw: string) {
      packets.push(JSON.parse(raw));
      const headers = {
        "x-ci-agent-actor-uid": scope.actorUid, "x-ci-agent-artifact-id": scope.artifactId, "x-ci-agent-plan-hash": planHash,
        "content-type": "application/json", "set-cookie": "not-forwarded", ...(mismatch && { [mismatch]: "wrong" }),
      };
      const response = Object.assign(new EventEmitter(), { complete: true, statusCode: sequence.shift(), headers, destroy() {} });
      receive(response);
      if (size) response.emit("data", Buffer.alloc(size));
      response.emit("end");
    } });
  });
  return { packets, channel: plannotatorChannel(endpoint, scope) };
}

it("uses a dedicated UID-only template, with no credentials, checkout or writable mounts", () => {
  const image = "example/plan@sha256:" + "a".repeat(64);
  const { template } = plannotatorTemplate("pool", { role: "test" }, image);
  expect(template.containers).toEqual([{
    name: "plannotator", image, volumeMounts: [{ name: "trust", mountPath: "/run/ci-agent-trust" }],
    securityContext: { capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE", "SETUID", "SETGID"] } },
  }]);
  expect(template.volumes).toEqual([{ name: "trust", systemInfo: {
    dataSources: [{ actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } }],
  } }]);
  expect(() => plannotatorTemplate("pool", {}, image)).toThrow();
  expect(() => plannotatorTemplate("pool", { role: "test" }, "example/plan:latest")).toThrow();
  expect(() => plannotatorChannel({ ...endpoint, origin: "http://router.example" }, scope)).toThrow();
});

it("retries only router startup, scopes the capability to one channel and projects only the bound response", async () => {
  const { packets, channel } = fixture([503, 204, 200, 204, 204]);
  const signal = AbortSignal.timeout(5000);
  await channel.open(markdown, signal);
  expect(await channel.request({ method: "GET", path: "/" })).toEqual({
    body: Buffer.alloc(0), statusCode: 200, contentType: "application/json",
  });
  await channel.stop();
  channel.close();
  const next = plannotatorChannel(endpoint, scope);
  await next.open(markdown, signal);
  next.close();
  const id = { actorUid: scope.actorUid, artifactId: scope.artifactId, planHash };
  expect(packets).toEqual([{ ...id, markdown }, { ...id, markdown }, { ...id, method: "GET", path: "/" }, id, { ...id, markdown }]);
  expect(https.mock.calls.map(([url]) => url.pathname)).toEqual(
    ["open", "open", "request", "stop", "open"].map(op => "/ci-agent/plannotator/" + op));
  const caps = https.mock.calls.map(([, options]) => {
    expect(options.agent.options.rejectUnauthorized).toBe(true);
    expect(options.headers["ate-target-actor"]).toBe("pool/editor");
    return options.headers.Authorization;
  });
  expect(caps[0]).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
  expect(new Set(caps.slice(0, 4)).size).toBe(1);
  expect(caps[4]).not.toBe(caps[0]);
});

it.each(["x-ci-agent-actor-uid", "x-ci-agent-artifact-id", "x-ci-agent-plan-hash"])("rejects mismatched %s", async header => {
  const { channel } = fixture([204], header);
  await expect(channel.open(markdown, AbortSignal.timeout(5000))).rejects.toThrow("request failed");
  expect(https).toHaveBeenCalledTimes(1);
  channel.close();
});

it("blocks path confusion, changed plans and oversized content without replaying decisions", async () => {
  const { channel } = fixture([503, 200], undefined, 7 * 1024 * 1024 + 1);
  await expect(channel.open(markdown + "!", AbortSignal.timeout(5000))).rejects.toThrow();
  await expect(channel.open("a".repeat(1048577), AbortSignal.timeout(5000))).rejects.toThrow();
  for (const path of ["/api/approve", "/api/plan?file=x", "//outside", "/api/file", "/assets/../file.js", "/assets/file.js?file=x"]) {
    await expect(channel.request({ method: "GET", path })).rejects.toThrow();
  }
  await expect(channel.request({ method: "POST", path: "/api/deny", body: "{}" })).rejects.toThrow();
  await expect(channel.request({ method: "POST", path: "/api/approve", body: "a".repeat(1048577) })).rejects.toThrow();
  expect(https).not.toHaveBeenCalled();
  await expect(channel.request({ method: "POST", path: "/api/feedback", body: "{}" })).rejects.toThrow();
  expect(https).toHaveBeenCalledTimes(1);
  await expect(channel.request({ method: "GET", path: "/api/plan" })).rejects.toThrow();
  channel.close();
});

it("accepts the embedded CLI page only on root GET and limits it to 32 MiB", async () => {
  const { channel } = fixture([200, 200, 200],  undefined, 21_035_099);
  expect((await channel.request({ method: "GET", path: "/" })).body.length).toBe(21_035_099);
  await expect(channel.request({ method: "HEAD", path: "/" })).rejects.toThrow();
  await expect(channel.request({ method: "GET", path: "/api/plan" })).rejects.toThrow();
  channel.close();
  const huge = fixture([200], undefined, 32 * 1024 * 1024 + 1);
  await expect(huge.channel.request({ method: "GET", path: "/" })).rejects.toThrow();
  huge.channel.close();
});

it("serves only packed static asset basenames through the bound actor channel", async () => {
  const { channel, packets } = fixture([200]);
  await channel.request({ method: "GET", path: "/assets/index-Ab12.js" });
  expect(packets).toEqual([expect.objectContaining({ method: "GET", path: "/assets/index-Ab12.js" })]);
  await expect(channel.request({ method: "POST", path: "/assets/index-Ab12.js", body: "{}" })).rejects.toThrow();
  channel.close();
});
