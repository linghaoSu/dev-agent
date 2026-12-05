import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
// @ts-expect-error ws is installed without declarations.
import WebSocket from "ws";

export async function watchBrowser(input: {
  api: string;
  origin: string;
  cookie: string;
  taskId: string;
  relayPort: number;
  noVnc: string;
  directory: string;
}) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const root = await mkdtemp(path.join(input.directory, "nginx-"));
  const configuration = path.join(root, "nginx.conf");
  await writeFile(configuration, `
pid nginx.pid;
master_process off;
events {}
http {
  access_log off;
  client_body_temp_path client_body_temp;
  proxy_temp_path proxy_temp;
  fastcgi_temp_path fastcgi_temp;
  uwsgi_temp_path uwsgi_temp;
  scgi_temp_path scgi_temp;
  upstream ci_agent_server { server ${new URL(input.api).host}; }
  upstream selenium_preview { server ${new URL(input.noVnc).host}; }
  upstream selenium_preview_relay { server 127.0.0.1:${input.relayPort}; }
  server {
    listen 127.0.0.1:${port};
    location = /health { return 204; }
    include "${path.resolve("deploy/examples/selenium-preview.nginx.conf")}";
  }
}
`);
  const nginx = spawn("nginx", ["-p", root + "/", "-c", configuration, "-g", "daemon off;"], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  const nginxExited = once(nginx, "close");
  let viewer: InstanceType<typeof WebSocket> | undefined;
  const stop = async () => {
    viewer?.terminate();
    nginx.kill();
    await nginxExited;
    await rm(root, { recursive: true, force: true });
  };
  const base = `http://127.0.0.1:${port}`;
  const socketPath = `/web/browser-preview/${input.taskId}/websockify`;
  try {
    let ready = false;
    for (let attempts = 0; attempts < 40 && nginx.exitCode === null; attempts++) {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (res?.status === 204) { ready = true; break; }
      await sleep(100);
    }
    assert(ready, "Synthetic authenticated preview ingress never became ready");
    const page = `${base}/web/browser-preview/vnc.html`;
    assert.equal((await fetch(page)).status, 401);
    const headers = { cookie: input.cookie, origin: input.origin };
    assert.equal((await fetch(page, { headers })).status, 200);
    const url = base.replace(/^http/u, "ws") + socketPath;
    const anonymous = new WebSocket(url, ["binary"], { headers: { origin: input.origin }, handshakeTimeout: 3_000 });
    const [, denial] = await once(anonymous, "unexpected-response");
    assert.equal(denial.statusCode, 401);
    denial.resume();
    anonymous.on("error", () => {});
    anonymous.terminate();
    viewer = new WebSocket(url, ["binary"], { headers, handshakeTimeout: 3_000 });
    const closed = once(viewer, "close");
    const [banner] = await once(viewer, "message", { signal: AbortSignal.timeout(5_000) });
    assert.equal(banner.toString(), "RFB 003.008\n");
    return { closed, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
