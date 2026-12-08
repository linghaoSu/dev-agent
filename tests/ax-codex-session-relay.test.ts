import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { AX_CODEX_WORKSPACE_RELAY_PORT } from "../packages/runner/src/ax/execution.ts";

const helper = fileURLToPath(new URL("../docker/ax-codex-session-relay.mjs", import.meta.url));

it("relays a single workspace loopback connection with framed input and output", async () => {
  const relay = spawn(process.execPath, [helper, "workspace", String(AX_CODEX_WORKSPACE_RELAY_PORT)], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(relay, "close");
  const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    const ready = await lines.next();
    expect(ready.value).toBe(`ready ${AX_CODEX_WORKSPACE_RELAY_PORT}`);
    socket = createConnection({ host: "127.0.0.1", port: AX_CODEX_WORKSPACE_RELAY_PORT, allowHalfOpen: true });
    await once(socket, "connect");
    const received = once(socket, "data");
    relay.stdin.write("data bW9kZWwtcmVwbHk=\n");
    expect((await received)[0]).toEqual(Buffer.from("model-reply"));
    socket.end("terminal-input");
    expect(await lines.next()).toMatchObject({ value: "data dGVybWluYWwtaW5wdXQ=" });
    expect(await lines.next()).toMatchObject({ value: "end" });
    relay.stdin.end("end\n");
    expect(await closed).toEqual([0, null]);
  } finally {
    socket?.destroy();
    if (relay.exitCode === null) relay.kill();
    await closed;
  }
});

it("refuses an app-server target outside the original session execution", async () => {
  const relay = spawn(process.execPath, [helper, "app-server", "../auth"], { stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(relay, "close");
  let diagnostic = "";
  relay.stderr.on("data", chunk => { diagnostic += String(chunk); });
  expect(await closed).toEqual([1, null]);
  expect(diagnostic.trim()).toBe("AX Codex session relay failed");
});

it("forwards Git request encoding and discards only the interrupted response", async () => {
  const relay = spawn(process.execPath, [helper, "workspace-git", "42021"], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(relay, "close");
  const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
  const url = "http://127.0.0.1:42021/fixture/repo.git/git-upload-pack";
  try {
    expect(await lines.next()).toMatchObject({ value: "ready 42021" });
    const body = gzipSync("synthetic git negotiation");
    const interrupted = fetch(url, { method: "POST", headers: { "content-encoding": "gzip" },
      body: new Uint8Array(body) }).then(response => response.text());
    void interrupted.catch(() => {});
    const request = await lines.next();
    expect(JSON.parse(request.value!.slice(8))).toMatchObject({ method: "POST", headers: { "content-encoding": "gzip" } });
    expect(await lines.next()).toMatchObject({ value: `data ${body.toString("base64")}` });
    expect(await lines.next()).toMatchObject({ value: "end" });
    relay.stdin.write('response {"status":200}\ndata cGFydGlhbA==\nabort\n');
    await expect(interrupted).rejects.toThrow();

    const repeated = fetch(url, { method: "POST" }).then(response => response.text());
    void repeated.catch(() => {});
    expect(await lines.next()).toMatchObject({ value: expect.stringContaining("request ") });
    expect(await lines.next()).toMatchObject({ value: "end" });
    relay.stdin.write('response {"status":200}\ndata Y29tcGxldGU=\nend\n');
    await expect(repeated).resolves.toBe("complete");
    relay.stdin.end();
    expect(await closed).toEqual([0, null]);
  } finally {
    if (relay.exitCode === null) relay.kill();
    await closed;
  }
});
