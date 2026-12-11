import { readFileSync } from "node:fs";
import { get } from "node:https";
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
    .refine(value => value.split(".").every(part => part.length <= 63 && dnsLabel.test(part))), allowControlledStop: z.boolean().optional(), allowRunningControlledStop: z.boolean().optional() }).strict()).min(1).max(12),
  kubernetes: access.extend({ origin: z.string().refine(value => Boolean(endpoint(value))) }).strict(),
  substrate: access.extend({ address: z.string().regex(/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):[0-9]{1,5}$/i)
    .refine(value => Boolean(endpoint(`https://${value}`))) }).strict(),
}).strict();

export function createAxWorkerPoolOperator(filename: string, scope: Pick<AxWorkerPoolOperator, "atespace" | "client" | "db" | "controlledStop">,
  taskReaderTokenFile?: string): { operator: AxWorkerPoolOperator; close(): void } {
  const settings = configuration.parse(JSON.parse(readFileSync(file.parse(filename), "utf8")));
  if (settings.substrate.tokenFile === taskReaderTokenFile || settings.kubernetes.tokenFile === settings.substrate.tokenFile) {
    throw new Error("AX operator credentials must be separate");
  }
  const { kubernetes, pools } = settings;
  const origin = new URL(kubernetes.origin);
  const ca = readFileSync(kubernetes.caFile);
  const substrate = connectSubstrateWorkerPoolReader(settings.substrate);
  return {
    operator: { ...scope, pools, substrate, controlledStopPools: new Set(pools.filter(pool => pool.allowControlledStop)
      .map(pool => `${pool.namespace}/${pool.name}`)), runningControlledStopPools: new Set(pools.filter(pool => pool.allowControlledStop && pool.allowRunningControlledStop)
      .map(pool => `${pool.namespace}/${pool.name}`)), getPool: (ref, signal) => getKubernetesWorkerPool(
      (url, requestSignal) => readResource(new URL(url, origin), ca, kubernetes.tokenFile, requestSignal), ref, signal) },
    close: () => substrate.close(),
  };
}

export function loadAxWorkerPoolOperator(filename: string, scope: Parameters<typeof createAxWorkerPoolOperator>[1],
  taskReaderTokenFile: string | undefined, warn: (message: string) => void): ReturnType<typeof createAxWorkerPoolOperator> | undefined {
  try {
    return createAxWorkerPoolOperator(filename, scope, taskReaderTokenFile);
  } catch {
    warn("AX WorkerPool operator configuration could not be loaded");
  }
}

function readResource(url: URL, ca: Buffer, tokenFile: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = get(url, { ca, signal, headers: { authorization: readWorkerOperatorBearer(tokenFile), accept: "application/json" } }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error("AX operator Kubernetes read failed"));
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
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new Error("AX operator Kubernetes response was invalid")); }
      });
    });
    request.once("error", reject);
  });
}
