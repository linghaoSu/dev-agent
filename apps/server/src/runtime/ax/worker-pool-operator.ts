import { readFileSync } from "node:fs";
import { request } from "node:https";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { connectSubstrateWorkerPoolReader, readWorkerOperatorBearer } from "@ci-agent/runner/src/ax/substrate-worker-pools.ts";
import type { AxWorkerPoolOperator } from "../../http/ax-worker-pools.ts";
import { getKubernetesWorkerPool } from "./kubernetes-worker-pools.ts";

const file = z.string().refine(value => isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value));
const access = z.object({ caFile: file, tokenFile: file });
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function endpoint(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) return url;
  } catch { /* invalid endpoint */ }
}

const configuration = z.object({
  pools: z.array(z.object({ namespace: z.string().max(63).regex(dnsLabel), name: z.string().max(253)
    .refine(value => value.split(".").every(part => part.length <= 63 && dnsLabel.test(part))), maxReplicas: z.number().int().min(1).max(2_147_483_647).optional() }).strict()).min(1).max(12),
  kubernetes: access.extend({ origin: z.string().refine(value => Boolean(endpoint(value))) }).strict(),
  kubernetesScaleTokenFile: file.optional(),
  substrate: access.extend({ address: z.string().regex(/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):[0-9]{1,5}$/i)
    .refine(value => Boolean(endpoint(`https://${value}`))) }).strict(),
}).strict();

export function createAxWorkerPoolOperator(filename: string, scope: Pick<AxWorkerPoolOperator, "atespace" | "client" | "db">,
  taskReaderTokenFile?: string): { operator: AxWorkerPoolOperator; close(): void } {
  const settings = configuration.parse(JSON.parse(readFileSync(file.parse(filename), "utf8")));
  if (settings.substrate.tokenFile === taskReaderTokenFile || settings.kubernetes.tokenFile === settings.substrate.tokenFile) {
    throw new Error("AX operator credentials must be separate");
  }
  const { kubernetes, pools, kubernetesScaleTokenFile } = settings;
  const origin = new URL(kubernetes.origin);
  const ca = readFileSync(kubernetes.caFile);
  const maxReplicas = new Map(pools.flatMap<[string, number]>(pool => pool.maxReplicas === undefined ? [] : [[`${pool.namespace}/${pool.name}`, pool.maxReplicas]]));
  if (kubernetesScaleTokenFile && [taskReaderTokenFile, kubernetes.tokenFile, settings.substrate.tokenFile].includes(kubernetesScaleTokenFile)) {
    throw new Error("AX operator scale credential must be separate");
  }
  const substrate = connectSubstrateWorkerPoolReader(settings.substrate);
  return {
    operator: { ...scope, pools, substrate, getPool: (ref, signal) => getKubernetesWorkerPool(async (url, requestSignal) => {
      const response = await requestResource(new URL(url, origin), ca, kubernetes.tokenFile, requestSignal);
      if (response.status !== 200) throw new Error("AX operator Kubernetes read failed");
      return response.body;
    }, ref, signal), ...(kubernetesScaleTokenFile && maxReplicas.size ? { scale: { maxReplicas,
      transport: ({ path, signal, body }) => requestResource(new URL(path, origin), ca, kubernetesScaleTokenFile, signal, body),
    } } : {}) },
    close: () => substrate.close(),
  };
}

export function loadAxWorkerPoolOperator(filename: string, scope: Pick<AxWorkerPoolOperator, "atespace" | "client" | "db">,
  taskReaderTokenFile: string | undefined, warn: (message: string) => void): ReturnType<typeof createAxWorkerPoolOperator> | undefined {
  try {
    return createAxWorkerPoolOperator(filename, scope, taskReaderTokenFile);
  } catch {
    warn("AX WorkerPool operator configuration could not be loaded");
  }
}

function requestResource(url: URL, ca: Buffer, tokenFile: string, signal: AbortSignal, payload?: object): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = { authorization: readWorkerOperatorBearer(tokenFile), accept: "application/json",
      ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) };
    const outgoing = request(url, { ca, signal, method: body ? "PUT" : "GET", headers }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve({ status: response.statusCode ?? 0, body: null });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 256 * 1024) {
          response.destroy(new Error("AX operator Kubernetes response exceeded its limit"));
        } else {
          chunks.push(chunk);
        }
      });
      response.once("error", reject);
      response.once("end", () => {
        try { resolve({ status: 200, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new Error("AX operator Kubernetes response was invalid")); }
      });
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}
