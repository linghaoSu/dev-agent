import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { request } from "node:http";
import { expect, it, vi } from "vitest";
// @ts-expect-error The manager runs as plain ESM.
import { startTestApis } from "../docker/substrate-review/manager-test-api.mjs";

const origins = ["http://*.example.test:*", "https://192.0.2.7:8443"];
const runPath = "https://intake.example.test/internal/substrate/runs/review-1";
const input = { actorUid: "actor-1", runId: "review-1", browserArtifactsVersion: 1 };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const options = { host: "127.0.0.1", port: 18441 };
const call = (path: string, headers = {}) => new Promise<{ status?: number; headers: object; text: string }>((resolve, reject) => {
  const req = request({ ...options, method: "POST", path, headers }, res => {
    let text = "";
    res.setEncoding("utf8").on("data", chunk => { text += chunk; });
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.once("error", reject);
  req.end("body");
});

it("binds an isolated loopback listener to its signed sorted slot, never to a request-supplied destination", async () => {
  const stop = new AbortController();
  const reply = { status: 201, body: Buffer.from("ok").toString("base64"),
    headers: { "content-type": "text/plain", "set-cookie": "secret", location: "https://outside.test", authorization: "never" } };
  const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(reply));
  let bridge;
  try {
    await expect(startTestApis(origins, runPath, { ...input, outputKind: "issue-plan" }, privateKey, stop.signal))
      .rejects.toThrow("browser review");
    await expect(startTestApis([...origins].reverse(), runPath, input, privateKey, stop.signal)).rejects.toThrow("policy");
    bridge = await startTestApis(origins, runPath, input, privateKey, stop.signal);
    expect(bridge.prompt).toContain("https://192.0.2.7:8443 -> http://127.0.0.1:18441");
    expect(bridge.prompt).not.toContain("intake.example");
    expect((await call("//outside.test")).status).toBe(403);
    expect((await call("http://outside.test")).status).toBe(403);
    expect((await call("/docs", { host: "outside.test" })).status).toBe(403);
    expect((await call("/docs", { origin: "https://outside.test" })).status).toBe(403);
    expect((await call("/docs", { "sec-fetch-site": "same-site" })).status).toBe(403);
    expect(post).not.toHaveBeenCalled();
    const result = await call("/apis/a?b=c", { authorization: "Bearer demo", cookie: "ignored", "x-target": "ignored" });
    expect(result).toMatchObject({ status: 201, text: "ok", headers: { "content-type": "text/plain" } });
    expect(JSON.stringify(result.headers)).not.toMatch(/set-cookie|location|authorization/);
    const [url, init] = post.mock.calls[0]!;
    expect(url).toEqual(runPath + "/test-request");
    const raw = String(init?.body);
    const body = JSON.parse(raw);
    expect(body).toEqual({ index: 1, method: "POST", path: "/apis/a?b=c", headers: { authorization: "Bearer demo" },
      body: Buffer.from("body").toString("base64"), nonce: expect.stringMatching(/^[0-9a-f-]{36}$/),
      policyDigest: createHash("sha256").update(JSON.stringify(origins)).digest("hex") });
    const h = new Headers(init?.headers);
    expect(h.get("authorization")).toBe("Bearer substrate-egress-placeholder");
    expect(verify(null, Buffer.concat([Buffer.from("ci-agent.substrate.review.test-request.v1\nreview-1\nactor-1\n"),
      createHash("sha256").update(raw).digest()]), publicKey, Buffer.from(h.get("x-dev-agent-manager-signature")!, "base64url"))).toBe(true);
    reply.status = 302;
    expect((await call("/docs")).status).toBe(502);
    post.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await call("/docs")).status).toBe(502);
    expect(post).toHaveBeenCalledTimes(3);
    expect(new Set(post.mock.calls.map(([, value]) => JSON.parse(String(value?.body)).nonce)).size).toBe(3);
    stop.abort();
    await expect(call("/docs")).rejects.toThrow();
  } finally {
    bridge?.close();
    post.mockRestore();
  }
});
