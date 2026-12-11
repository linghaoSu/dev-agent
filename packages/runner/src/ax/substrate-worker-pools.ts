import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import type { AxTaskRef } from "./client.ts";
import { unaryRpc } from "../transport/grpc.ts";

export interface WorkerRegistration {
  metadata: { name: string; uid: string };
  workerNamespace: string;
  workerPool: string;
  workerPodUid: string;
  status?: { state: number };
}

export interface WorkerActorAssignment {
  actor: AxTaskRef;
  actorUid: string;
  metadata?: { createTime?: { seconds: string; nanos: number } };
  occupancyOnly?: boolean;
}

export function readWorkerOperatorBearer(filename: string): string {
  const token = readFileSync(filename, "utf8").trim();
  if (!token || Buffer.byteLength(token) > 32_768 || /[\x00-\x20\x7f]/.test(token)) throw new Error("Invalid AX operator credential");
  return `Bearer ${token}`;
}

export function connectSubstrateWorkerPoolReader(input: { address: string; caFile: string; tokenFile: string }): SubstrateWorkerPoolReader {
  return new SubstrateWorkerPoolReader(input.address, grpc.credentials.createSsl(readFileSync(input.caFile)), () => {
    const metadata = new grpc.Metadata();
    metadata.set("authorization", readWorkerOperatorBearer(input.tokenFile));
    return metadata;
  });
}

/** Read the complete listing or fail, including when it exceeds the snapshot budget. */
async function completePages<T>(read: (pageToken: string) => Promise<{ items: T[]; nextPageToken: string }>): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let token = "";
  for (let page = 0; page < 8; page++) {
    const { items: batch, nextPageToken } = await read(token);
    items.push(...batch);
    if (!nextPageToken) return items;
    if (seen.has(nextPageToken)) break;
    seen.add(nextPageToken);
    token = nextPageToken;
  }
  throw new Error("Substrate Worker listing was incomplete");
}

export const loadSubstrateWorkerPoolService = (): grpc.ServiceDefinition =>
  loadSync(fileURLToPath(new URL("./substrate-worker-pools.proto", import.meta.url)),
    { defaults: true, longs: String })["ateapi.Control"] as grpc.ServiceDefinition;

export class SubstrateWorkerPoolReader {
  private readonly service = loadSubstrateWorkerPoolService();
  private readonly client: grpc.Client;

  /** Supply a dedicated operator channel, separate from the Task provenance channel. */
  constructor(address: string, credentials: grpc.ChannelCredentials, private readonly authorize: () => grpc.Metadata) {
    const Control = grpc.makeGenericClientConstructor(this.service, "Control");
    this.client = new Control(address, credentials, { "grpc.max_receive_message_length": 4 * 1024 * 1024 });
  }

  close(): void { this.client.close(); }

  listWorkers(signal: AbortSignal): Promise<WorkerRegistration[]> {
    return completePages(async pageToken => {
      const result = await this.read<{ workers: WorkerRegistration[]; nextPageToken: string }>("ListWorkers", { pageToken }, signal);
      return { items: result.workers, nextPageToken: result.nextPageToken };
    });
  }

  listAssignments(worker: WorkerRegistration, signal: AbortSignal): Promise<WorkerActorAssignment[]> {
    return completePages(async pageToken => {
      const result = await this.read<{ actorAssignments: WorkerActorAssignment[]; nextPageToken: string }>(
        "ListWorkerActorAssignments", { worker: { name: worker.metadata.name }, pageToken,
          expectedWorkerUid: worker.metadata.uid, expectedWorkerPodUid: worker.workerPodUid }, signal);
      return { items: result.actorAssignments, nextPageToken: result.nextPageToken };
    });
  }

  private async read<T>(method: string, request: object, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    return await unaryRpc<T>(this.client, this.service[method]!, { ...request, pageSize: 100 },
      { timeoutMs: 5_000, metadata: this.authorize(), signal });
  }
}
