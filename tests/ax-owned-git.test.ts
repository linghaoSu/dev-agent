import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { AX_OWNED_GIT_URL, startAxOwnedGit } from "../apps/server/src/runtime/ax/session/owned-git.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";

it("passes compressed Git requests and only aborts incomplete, idle or expired exchanges", async () => {
  const contentType = "application/x-git-upload-pack-result";
  const body = gzipSync("synthetic git negotiation");
  let interruptedReply: ServerResponse | undefined;
  let streamingReply: ServerResponse | undefined;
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
      } else if (attempt >= 5) {
        streamingReply = response;
        response.flushHeaders();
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
  let frameArrived: (() => void) | undefined;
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
      else {
        frames.push(String(line).trimEnd());
        frameArrived?.();
        frameArrived = undefined;
      }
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
  const nextFrame = () => new Promise<void>(resolve => { frameArrived = resolve; });
  const startStreaming = async () => {
    await begin();
    await upload(body);
    const headers = nextFrame();
    const finished = end();
    await headers;
    expect(frames[0]).toBe(`response {"status":200,"contentType":"${contentType}"}`);
    return { reply: streamingReply!, finished };
  };
  const writeProgress = async (reply: ServerResponse, data: Buffer) => {
    const received = nextFrame();
    reply.write(data);
    await received;
  };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms).unref();
    return controller.signal;
  });
  try {
    const relay = await startAxOwnedGit({ guest, task: { name: "workspace", atespace: "fixture" },
      gitlabUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, repositories: ["fixture/repo"],
      accessToken: async () => "synthetic-git-auth", deadline: Date.now() + 150_000, startupSignal: AbortSignal.timeout(10_000) });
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

      const progressing = await startStreaming();
      const packFrames = [Buffer.alloc(8192, 1), Buffer.alloc(8192, 2), Buffer.alloc(8192, 3)];
      await writeProgress(progressing.reply, packFrames[0]!);
      await vi.advanceTimersByTimeAsync(25_000);
      await writeProgress(progressing.reply, packFrames[1]!);
      await vi.advanceTimersByTimeAsync(25_000);
      await writeProgress(progressing.reply, packFrames[2]!);
      await vi.advanceTimersByTimeAsync(11_000);
      progressing.reply.end();
      const completedFrames = await progressing.finished;
      expect(completedFrames.at(-1)).toBe("end");
      expect(Buffer.concat(completedFrames.slice(1, -1).map(line => Buffer.from(line.slice(5), "base64"))))
        .toEqual(Buffer.concat(packFrames));

      const stalled = await startStreaming();
      await writeProgress(stalled.reply, packFrames[0]!);
      await vi.advanceTimersByTimeAsync(60_001);
      expect((await stalled.finished).at(-1)).toBe("abort");

      const expiring = await startStreaming();
      await writeProgress(expiring.reply, packFrames[0]!);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await expiring.finished).at(-1)).toBe("abort");
      expect(guest.startProcess).toHaveBeenCalledOnce();
      expect(guest.followProcess).toHaveBeenCalledOnce();
    } finally {
      await relay.close();
    }
    expect(guest.stopProcess).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});
