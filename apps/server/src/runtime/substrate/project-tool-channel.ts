import { randomBytes } from "node:crypto";
import { Agent, request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { ProjectToolNotStartedError, type ProjectToolResult, type ProjectToolRun } from "@ci-agent/runner/src/project-tools.ts";
import type { SubstrateMetadata } from "@ci-agent/runner/src/substrate/control.ts";
import type { SessionActorEndpoint } from "./session-actor-channel.ts";

const MiB = 1024 * 1024;
const limit = 48 * MiB;
const name = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
class RouterPending extends Error {}

export function projectToolChannel(endpoint: SessionActorEndpoint, actor: SubstrateMetadata) {
  const { atespace, name: actorName, uid: actorUid } = actor;
  const origin = URL.parse(endpoint.origin);
  if (!origin || origin.protocol !== "https:" || origin.origin !== endpoint.origin ||
      !name.test(atespace) || !name.test(actorName) || !uuid.test(actorUid)) {
    throw new Error("Invalid project tool Actor endpoint");
  }
  const capability = randomBytes(32).toString("base64url");
  const agent = new Agent({ ...endpoint.tls, minVersion: "TLSv1.2", rejectUnauthorized: true, maxSockets: 1, keepAlive: true });

  function call<T>(op: "ready" | "warm" | "warm-wait" | "verify" | "run", input: object, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const packet = JSON.stringify({ actorUid, ...input });
    const size = Buffer.byteLength(packet);
    if (size > limit + MiB) throw new ProjectToolNotStartedError("Project tool packet too large");
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Project tool Actor request failed"));
      const req = request(new URL("/ci-agent/project-tool/" + op, origin!), {
        method: "POST", signal, agent, headers: {
          "ate-target-actor": atespace + "/" + actorName, Authorization: "Bearer " + capability,
          "content-length": size, "content-type": "application/json",
        },
      }, res => {
        const { headers, statusCode = 0 } = res;
        res.on("error", fail).on("aborted", fail);
        if (op === "ready" && [502, 503, 504].includes(statusCode)) {
          reject(new RouterPending());
          res.destroy();
          return;
        }
        if (statusCode !== 200 || headers["x-ci-agent-actor-uid"] !== actorUid) {
          fail();
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > (op === "run" ? limit + 7 * MiB : 64 * 1024)) { fail(); res.destroy(); }
          else chunks.push(chunk);
        }).on("end", () => {
          if (!res.complete) return fail();
          try { resolve(JSON.parse(Buffer.concat(chunks, length).toString("utf8"))); }
          catch { fail(); }
        });
      });
      req.on("error", fail).end(packet);
    });
  }

  return {
    async ready(signal: AbortSignal) {
      // Only the idempotent handshake is retried. A lost command response
      // must not be interpreted as permission to dispatch the command again.
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
      for (;;) {
        try { await call("ready", {}, bounded); return; }
        catch (error) {
          if (!(error instanceof RouterPending)) throw error;
          await delay(500, undefined, { signal: bounded });
        }
      }
    },
    async warm(marker: string, script: string, signal: AbortSignal, parentMarker?: string) {
      type WarmReply = { pending: true } | { pending?: false; bytes: number };
      let reply = await call<WarmReply>("warm", { marker, script, parentMarker }, signal);
      while (reply.pending === true) reply = await call<WarmReply>("warm-wait", {}, signal);
      const { bytes } = reply;
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid project tool footprint");
      return bytes;
    },
    async verify(marker: string, verify: string, tools: string[], signal: AbortSignal) {
      const { digests } = await call<{ digests: Record<string, string> }>("verify", { marker, verify, tools }, signal);
      if (!digests || Object.keys(digests).length !== tools.length ||
          tools.some(tool => !Object.hasOwn(digests, tool) || !/^[a-f0-9]{64}$/.test(digests[tool]))) {
        throw new Error("Invalid project tool digest");
      }
      return digests;
    },
    async run({ files, argv, initialize, writable, signal }: ProjectToolRun): Promise<ProjectToolResult> {
      const result = await call<ProjectToolResult & { started?: boolean }>("run", { files, argv, initialize, writable }, signal);
      if (result.started === false) throw new ProjectToolNotStartedError("Project tool command not started");
      if (!Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255 ||
          typeof result.stdout !== "string" || typeof result.stderr !== "string" ||
          Buffer.byteLength(result.stdout) > MiB / 2 || Buffer.byteLength(result.stderr) > MiB / 2) {
        throw new Error("Invalid project tool response");
      }
      return writable ? result : { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    },
    close() { agent.destroy(); },
  };
}
