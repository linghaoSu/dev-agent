import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { AX_OWNED_GIT_URL, startAxOwnedGit } from "../apps/server/src/runtime/ax/session/owned-git.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";

it("passes compressed Git requests and keeps the same relay after an interrupted exchange", async () => {
  const contentType = "application/x-git-upload-pack-result";
  const body = gzipSync("synthetic git negotiation");
  let interruptedReply: ServerResponse | undefined;
  const observed: { encoding?: string; body: Buffer }[] = [];
  let attempts = 0;
  let interruptReceived!: () => void;
  const requestInterrupted = new Promise<void>(resolve => { interruptReceived = resolve; });
  const upstream = createServer(async (request, response) => {
    const attempt = ++attempts;
    if (attempt === 2) {
      request.once("data", () => {
        request.destroy();
        interruptReceived();
      });
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      observed.push({ encoding: request.headers["content-encoding"], body: Buffer.concat(chunks) });
      response.writeHead(200, { "content-type": contentType });
      if (attempt === 3) {
        interruptedReply = response;
        response.write("partial");
      } else {
        response.end("complete");
      }
    } catch {
      response.destroy();
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const offsets = { stdout: 0, stderr: 0 };
  const exited = { processId: "git-relay", state: "PROCESS_STATE_EXITED", exitCode: 0 } as const;
  let forward!: (line: string) => Promise<void>;
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const frames: string[] = [];
  const guest = {
    startProcess: vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({ ...exited, state: "PROCESS_STATE_RUNNING" }),
    followProcess: vi.fn<AxGuestClient["followProcess"]>().mockImplementation(async (_task, _id, { onOutput }) => {
      forward = async line => { await onOutput!("stdout", Buffer.from(line + "\n"), offsets); };
      await forward(`ready ${new URL(AX_OWNED_GIT_URL).port}`);
      await closed;
      return { process: exited, offsets };
    }),
    writeProcessInput: vi.fn<AxGuestClient["writeProcessInput"]>().mockImplementation(async (_task, _id, line, options) => {
      if (options?.close) finish();
      else frames.push(String(line).trimEnd());
      if (String(line).startsWith("data ") && interruptedReply) {
        interruptedReply.destroy();
        interruptedReply = undefined;
      }
    }),
    stopProcess: vi.fn<AxGuestClient["stopProcess"]>().mockResolvedValue(exited),
  };
  const begin = () => forward("request " + JSON.stringify({ method: "POST", path: "/fixture/repo.git/git-upload-pack",
    headers: { "content-type": "application/x-git-upload-pack-request", "content-encoding": "gzip", "content-length": String(body.length) } }));
  const upload = (bytes: Buffer) => forward("data " + bytes.toString("base64"));
  const end = async () => { await forward("end"); return frames.splice(0); };
  try {
    const relay = await startAxOwnedGit({ guest, task: { name: "workspace", atespace: "fixture" },
      gitlabUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, repositories: ["fixture/repo"],
      accessToken: async () => "synthetic-git-auth", deadline: Date.now() + 30_000, startupSignal: AbortSignal.timeout(10_000) });
    try {
      const complete = [`response {"status":200,"contentType":"${contentType}"}`, "data Y29tcGxldGU=", "end"];
      await begin();
      await upload(body);
      expect(await end()).toEqual(complete);
      await begin();
      await upload(body.subarray(0, 1));
      await requestInterrupted;
      await upload(body.subarray(1));
      expect(await end()).toEqual(['response {"status":502}', "end"]);
      await begin();
      await upload(body);
      expect(await end()).toEqual([complete[0], "data cGFydGlhbA==", "abort"]);
      await begin();
      await upload(body);
      expect(await end()).toEqual(complete);
      expect(observed).toEqual(Array.from({ length: 3 }, () => ({ encoding: "gzip", body })));
      expect(guest.startProcess).toHaveBeenCalledOnce();
      expect(guest.followProcess).toHaveBeenCalledOnce();
    } finally {
      await relay.close();
    }
    expect(guest.stopProcess).not.toHaveBeenCalled();
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});
