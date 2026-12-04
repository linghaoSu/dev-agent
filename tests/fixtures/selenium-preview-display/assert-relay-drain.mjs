import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

const task = process.argv[2];
const origin = "http://127.0.0.1:7901";
const display = "ws://127.0.0.1:7900/websockify";
const relay = spawn(process.execPath, ["selenium-preview-relay.mjs", task, display, "7901"], { stdio: "inherit" });
const viewers = [];
const budget = AbortSignal.timeout(12_000);
const exited = once(relay, "exit", { signal: budget });
void exited.catch(() => undefined);

async function waitFor(condition, message) {
  while (!budget.aborted) {
    if (await condition()) return;
    await delay(50);
  }
  throw new Error(message);
}

async function displayConnectionCount(port) {
  const suffix = ":" + port.toString(16).toUpperCase();
  const rows = (await readFile("/proc/net/tcp", "utf8")).trim().split("\n").slice(1);
  return rows.filter(row => {
    const [, localAddress, , state, , , , , , inode] = row.trim().split(/\s+/);
    // TIME_WAIT has no application socket; LISTEN is the server itself.
    return localAddress.endsWith(suffix) && state !== "0A" && inode !== "0";
  }).length;
}

async function openViewer() {
  const url = `${origin.replace("http:", "ws:")}/web/browser-preview/${task}/websockify`;
  const socket = new WebSocket(url, ["binary"], { handshakeTimeout: 2000 });
  viewers.push(socket);
  let buffer = Buffer.alloc(0);
  socket.on("message", chunk => { buffer = Buffer.concat([buffer, chunk]); });
  async function receive(size) {
    while (buffer.length < size) await once(socket, "message", { signal: budget });
    const data = buffer.subarray(0, size);
    buffer = buffer.subarray(size);
    return data;
  }
  assert.equal(String(await receive(12)), "RFB 003.008\n");
  return { socket, receive };
}

async function receiveFirstPixels({ socket, receive }) {
  socket.send(Buffer.from("RFB 003.008\n"));
  const [options] = await receive(1);
  assert.ok((await receive(options)).includes(1), "Expected private no-password viewer fixture");
  socket.send(Buffer.of(1));
  assert.equal((await receive(4)).readUInt32BE(), 0, "Expected successful VNC handshake");
  socket.send(Buffer.of(1));
  const init = await receive(24);
  const [width, height, bitsPerPixel] = [init.readUInt16BE(), init.readUInt16BE(2), init[4]];
  const nameLength = init.readUInt32BE(20);
  assert.ok(nameLength <= 4096 && [8, 16, 32].includes(bitsPerPixel), "Unexpected RFB display format");
  await receive(nameLength);
  socket.send(Buffer.of(2, 0, 0, 1, 0, 0, 0, 0)); // SetEncodings: Raw.
  socket.send(Buffer.of(3, 0, 0, 0, 0, 0, 0, 1, 0, 1)); // One requested pixel.
  const update = await receive(4);
  assert.ok(update[0] === 0 && update.readUInt16BE(2) > 0, "Expected framebuffer update");
  const rectangle = await receive(12);
  const rectW = rectangle.readUInt16BE(4), rectH = rectangle.readUInt16BE(6);
  assert.ok(rectW > 0 && rectW <= width && rectH > 0 && rectH <= height && rectangle.readInt32BE(8) === 0, "Expected Raw pixels");
  await receive(rectW * rectH * (bitsPerPixel / 8));
}

try {
  await waitFor(async () => {
    const result = await fetch(origin, { signal: AbortSignal.timeout(200) }).catch(() => undefined);
    return result?.status === 404;
  }, "Preview relay did not start");
  const [active] = await Promise.all([openViewer(), openViewer()]);
  await receiveFirstPixels(active);
  assert.equal(await displayConnectionCount(7900), 2, "Expected two application sockets at noVNC");
  assert.equal(await displayConnectionCount(5900), 2, "Expected two application sockets at VNC");
  const closed = viewers.map(viewer => once(viewer, "close", { signal: budget }));
  assert.equal(relay.kill("SIGTERM"), true);
  await Promise.all(closed);
  const [exitCode, signal] = await exited;
  assert.deepEqual([exitCode, signal], [0, null], "Relay should confirm graceful exit");
  await waitFor(async () => await displayConnectionCount(7900) === 0 && await displayConnectionCount(5900) === 0,
    "Display-side viewer sockets remained after relay exit");
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(500) }));
  console.log("Both viewers and both display-side connections closed before display destruction");
} finally {
  for (const viewer of viewers) viewer.terminate();
  if (relay.exitCode === null && relay.signalCode === null) relay.kill("SIGKILL");
  await exited.catch(() => undefined);
}
