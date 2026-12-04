import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { connect, constants, createServer } from "node:http2";
import { setTimeout as sleep } from "node:timers/promises";

import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import {
  planAxExecution, recoverAxExecution, startAxExecution, uploadAxExecution, type AxExecution,
} from "../../packages/runner/src/ax/execution.ts";

const [phase, address, atespace, name, savedPath, expectedHead] = process.argv.slice(2);
assert(address && /^127\.0\.0\.1:[0-9]+$/.test(address));
assert(atespace && name && savedPath && /^[a-f0-9]{40}$/.test(expectedHead ?? ""));
const task = { atespace, name };
const root = "/workspace/fixed-guest-router";
const releasePath = `${root}/release-child`;
const launchedPath = `${root}/launched-once`;
const router = new AxGuestClient({ address, insecure: true });
const startPath = "/ateenv.v1alpha.ProcessService/StartProcess";

async function guestFile(path: string) {
  const chunks = [];
  for await (const chunk of router.readFile(task, path)) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function waitFor<T>(read: () => Promise<T | undefined>) {
  for (let i = 0; i < 50; i++) {
    const available = await read();
    if (available !== undefined) return available;
    await sleep(100);
  }
  throw new Error("ACTOR did not publish the expected durable fixture receipt");
}

async function loseStartResponse(execution: AxExecution) {
  const upstream = connect(`http://${address}`);
  const proxy = createServer();
  const dropped = Promise.withResolvers<void>();
  void dropped.promise.catch(() => {});
  upstream.on("error", dropped.reject);
  const timer = setTimeout(() => dropped.reject(new Error("Timed out waiting for successful upstream Start")), 15_000);
  let requests = 0;
  proxy.on("stream", (downstream, headers) => {
    downstream.on("error", () => {});
    try {
      assert.equal(++requests, 1, "Start must be issued once");
      assert.equal(headers[":path"], startPath);
      assert.equal(headers["ate-target-actor"], `${task.atespace}/${task.name}`);
      const active = upstream.request({ ...headers, ":authority": address });
      let responseStatus: number | undefined;
      let grpcStatus: unknown;
      let bytes = 0;
      active.on("response", value => { responseStatus = value[":status"]; });
      active.on("trailers", value => { grpcStatus = value["grpc-status"]; });
      active.on("data", chunk => { bytes += chunk.length; });
      active.on("error", dropped.reject);
      active.on("end", () => {
        try {
          assert.equal(responseStatus, 200);
          assert.equal(grpcStatus, "0");
          assert(bytes > 5, "Router must return a real Guest StartProcess reply");
          // Forward the request, but make its successful reply unobservable to the caller.
          downstream.close(constants.NGHTTP2_CANCEL);
          dropped.resolve();
        } catch (error) {
          dropped.reject(error);
          downstream.close(constants.NGHTTP2_INTERNAL_ERROR);
        }
      });
      downstream.pipe(active);
    } catch (error) {
      dropped.reject(error);
      downstream.close(constants.NGHTTP2_INTERNAL_ERROR);
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const listener = proxy.address();
  assert(listener && typeof listener === "object");
  const caller = new AxGuestClient({ address: `127.0.0.1:${listener.port}`, insecure: true });
  try {
    await Promise.all([
      assert.rejects(startAxExecution(caller, execution, 45_000)),
      dropped.promise,
    ]);
    assert.equal(requests, 1);
  } finally {
    caller.close();
    upstream.destroy();
    proxy.close();
    clearTimeout(timer);
  }
}

try {
  if (phase === "start") {
    const workspace = await waitFor(async () => {
      try { return JSON.parse(await guestFile(`${root}/state/.ci-agent/executions/router-prepare/workspace.json`)).workspacePath as string; }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 14) return;
        throw error;
      }
    });
    assert(workspace.startsWith(`${root}/`));
    const upload = planAxExecution(task, {
      executionId: "router-lost-start", workspace: root, cwd: workspace,
      command: ["node", "/fixture/lifecycle-process.mjs", releasePath, launchedPath],
    });
    await writeFile(savedPath, JSON.stringify(upload.execution), { mode: 0o600, flag: "wx" });
    await uploadAxExecution(router, upload);
    await loseStartResponse(upload.execution);
    assert.equal(await recoverAxExecution(router, upload.execution), undefined);
    console.log(`Router acknowledged Start, downstream reply lost, attempt=${upload.execution.executionId} result=unconfirmed`);
  } else {
    assert.equal(phase, "recover");
    const saved: AxExecution = JSON.parse(await readFile(savedPath, "utf8"));
    assert.deepEqual(saved.task, task);
    await router.writeFile(task, releasePath, "go\n");
    let text = "";
    const result = await waitFor(() => recoverAxExecution(router, saved, {
      onOutput(source, data) { if (source === "stdout") text += data.toString(); },
    }));
    assert.equal(result.exitCode, 0);
    const line = /^LIFECYCLE_RUNNING ([^\r\n]+)\r?\n$/m.exec(text);
    assert(line);
    const proof = JSON.parse(line[1]!);
    assert.equal(proof.head, expectedHead);
    assert.equal(proof.content, "original\n");
    assert.equal(await guestFile(launchedPath), String(proof.pid));
    assert.equal(result.offsets.stdout, Buffer.byteLength(text));
    console.log(`Router recovered from persisted request after caller process exit, head=${proof.head} request=${saved.requestHash} bytes=${result.offsets.stdout} exit=0`);
  }
} finally {
  router.close();
}
