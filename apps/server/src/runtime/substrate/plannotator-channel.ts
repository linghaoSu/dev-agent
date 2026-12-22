import { isPlannotatorAssetPath } from "../../plannotator-assets.ts";
import { createHash, randomBytes } from "node:crypto";
import { Agent, request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import type { SubstrateActorTemplateSpec } from "@ci-agent/runner/src/substrate/control.ts";
import { actorTemplateComparisonKey } from "./review-template.ts";
import type { SessionActorEndpoint } from "./session-actor-channel.ts";

export interface PlanActorRequest {
  method: "GET" | "HEAD" | "POST";
  path: string;
  body?: string;
  signal?: AbortSignal;
}
export interface PlanActorResponse { statusCode: number; body: Buffer; contentType: string }
interface Binding { atespace: string; actorName: string; actorUid: string; artifactId: string; planHash: string }

export function plannotatorTemplate(atespace: string, workerSelector: Record<string, string>, image: string) {
  if (!Object.keys(workerSelector).length || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("Invalid Plannotator worker pool or image");
  }
  const template: SubstrateActorTemplateSpec = {
    metadata: { atespace, name: "" },
    workerSelector: { matchLabels: workerSelector },
    resources: { limits: { cpuMillicores: "500", memoryBytes: "536870912" } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "trust", systemInfo: { dataSources: [
      { actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } },
    ] } }],
    containers: [{
      name: "plannotator", image,
      volumeMounts: [{ name: "trust", mountPath: "/run/ci-agent-trust" }],
      securityContext: { capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE", "SETUID", "SETGID"] } },
    }],
  };
  const version = createHash("sha256").update(actorTemplateComparisonKey(template)).digest("hex").slice(0, 40);
  template.metadata.name = "ci-plannotator-" + version;
  return { version, template };
}

const MiB = 1024 * 1024;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const name = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
class RouterPending extends Error {}

export function plannotatorChannel(endpoint: SessionActorEndpoint, binding: Binding) {
  const { atespace, actorName, actorUid, artifactId, planHash } = binding;
  const origin = URL.parse(endpoint.origin);
  if (!origin || origin.protocol !== "https:" || origin.origin !== endpoint.origin ||
      !name.test(atespace) || !name.test(actorName) || !uuid.test(actorUid) || !uuid.test(artifactId) ||
      !/^[a-f0-9]{64}$/.test(planHash)) throw new Error("Invalid Plannotator Actor binding");
  const capability = randomBytes(32).toString("base64url");
  const agent = new Agent({ ...endpoint.tls, minVersion: "TLSv1.2", rejectUnauthorized: true, maxSockets: 4, keepAlive: true });

  function call(operation: "open" | "request" | "stop", extra: object, signal: AbortSignal, responseLimit = 0): Promise<PlanActorResponse> {
    signal.throwIfAborted();
    const packet = JSON.stringify({ actorUid, artifactId, planHash, ...extra });
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Plannotator Actor request failed"));
      const req = request(new URL("/ci-agent/plannotator/" + operation, origin!), {
        method: "POST", signal, agent, headers: {
          "ate-target-actor": atespace + "/" + actorName, Authorization: "Bearer " + capability,
          "content-length": Buffer.byteLength(packet), "content-type": "application/json",
        },
      }, res => {
        const { headers, statusCode = 0 } = res;
        res.on("error", fail).on("aborted", fail);
        if (operation === "open" && [502, 503, 504].includes(statusCode)) {
          reject(new RouterPending());
          res.destroy();
          return;
        }
        if ((operation === "request" ? statusCode < 200 || statusCode >= 300 : statusCode !== 204) ||
            headers["x-ci-agent-actor-uid"] !== actorUid || headers["x-ci-agent-artifact-id"] !== artifactId ||
            headers["x-ci-agent-plan-hash"] !== planHash) {
          fail();
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > responseLimit) { fail(); res.destroy(); }
          else chunks.push(chunk);
        }).on("end", () => {
          if (!res.complete) return fail();
          resolve({ body: Buffer.concat(chunks, length), statusCode, contentType: headers["content-type"] ?? "" });
        });
      });
      req.on("error", fail).end(packet);
    });
  }

  return {
    async open(markdown: string, signal: AbortSignal) {
      if (!markdown || Buffer.byteLength(markdown) > MiB || createHash("sha256").update(markdown).digest("hex") !== planHash) {
        throw new Error("Plannotator document changed");
      }
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
      for (;;) {
        try { await call("open", { markdown }, bounded); return; }
        catch (error) {
          if (!(error instanceof RouterPending)) throw error;
          await delay(500, undefined, { signal: bounded });
        }
      }
    },
    async request({ path, method, body, signal }: PlanActorRequest) {
      if (method === "POST"
        ? !["/api/approve", "/api/feedback"].includes(path) || typeof body !== "string" || Buffer.byteLength(body) > MiB
        : !["GET", "HEAD"].includes(method) || (!["/", "/api/plan"].includes(path) && !isPlannotatorAssetPath(path)) || body !== undefined) {
        throw new Error("Invalid Plannotator operation");
      }
      const timeout = AbortSignal.timeout(15_000);
      // Bound both legacy embedded pages and newer packed asset responses.
      const limit = method === "HEAD" ? 0 : method === "GET" && (path === "/" || isPlannotatorAssetPath(path)) ? 32 * MiB : 7 * MiB;
      return call("request", { method, path, body }, signal ? AbortSignal.any([signal, timeout]) : timeout, limit);
    },
    async stop() { await call("stop", {}, AbortSignal.timeout(2500)); },
    close() { agent.destroy(); },
  };
}
