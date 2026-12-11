import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { isNonZeroAxUuid, validateAxTaskRef, type AxTaskRef } from "./client.ts";
import { unaryRpc } from "../transport/grpc.ts";

export interface SubstrateMetadata extends AxTaskRef { uid: string; version: string; }
export interface SubstrateActor {
  metadata: SubstrateMetadata;
  actorTemplate: AxTaskRef;
  sourceTag?: AxTaskRef;
  status: { state: number; currentActorTemplateUid: string; workerAssignment?: { workerPodUid: string; worker: AxTaskRef } };
}
interface AxActorWorkerProof {
  actor: AxTaskRef;
  actorUid: string;
  actorTemplateUid: string;
  workerPodUid: string;
}
export interface SubstrateWorker { metadata: SubstrateMetadata; workerPodUid: string; }
export interface SubstrateVolumeMount {
  name: string;
  mountPath: string;
  /** True only when the observed template explicitly declares read-only. */
  readOnly?: boolean;
}
export interface SubstrateVolume {
  name: string;
  durableDir?: object | null;
  externalVolumeTemplate?: object | null;
  systemInfo?: object | null;
  image?: object | null;
}
export interface SubstrateActorTemplate {
  metadata: SubstrateMetadata;
  workerSelector?: { matchLabels: Record<string, string> };
  containers: Array<{ name: string; image: string; command: string[]; args: string[]; volumeMounts: SubstrateVolumeMount[] }>;
  /** Decodable template sources; their presence does not certify a running mount. */
  volumes?: SubstrateVolume[];
  sandboxConfig: { sandboxClass: number; configName: string };
}
export interface AxSubstrateReader {
  getActor(ref: AxTaskRef, signal?: AbortSignal): Promise<SubstrateActor | undefined>;
  getActorTemplate(ref: AxTaskRef, signal?: AbortSignal): Promise<SubstrateActorTemplate | undefined>;
}
export function loadSubstrateReadServiceDefinition(): grpc.ServiceDefinition {
  return loadSync(fileURLToPath(new URL("./substrate-read.proto", import.meta.url)), { defaults: true, longs: String })["ateapi.Control"] as grpc.ServiceDefinition;
}

/** Backend-only provenance. The service has no arbitrary RPC, launch, env or
 * write surface. Auth and trust roots come from deployment configuration. */
export class AxSubstrateReadClient implements AxSubstrateReader {
  private readonly client: grpc.Client;
  private readonly service = loadSubstrateReadServiceDefinition();
  private readonly timeoutMs: number;
  constructor(private readonly options: { address: string; insecure?: boolean; rpcTimeoutMs?: number; caFile?: string; tokenFile?: string; authority?: string }) {
    this.timeoutMs = options.rpcTimeoutMs ?? 10_000;
    if (!options.address.trim() || !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) throw new Error("Invalid Substrate provenance connection");
    const Client = grpc.makeGenericClientConstructor(this.service, "Control");
    this.client = new Client(options.address, options.insecure ? grpc.credentials.createInsecure() : grpc.credentials.createSsl(options.caFile ? readFileSync(options.caFile) : undefined),
      options.authority ? { "grpc.ssl_target_name_override": options.authority, "grpc.default_authority": options.authority } : undefined);
  }
  close(): void { this.client.close(); }
  getActor(ref: AxTaskRef, signal?: AbortSignal): Promise<SubstrateActor | undefined> { return this.read("GetActor", { actor: ref }, ref, signal); }
  getActorTemplate(ref: AxTaskRef, signal?: AbortSignal): Promise<SubstrateActorTemplate | undefined> { return this.read("GetActorTemplate", { actorTemplate: ref }, ref, signal); }
  async getWorker(name: string, signal?: AbortSignal, proof?: AxActorWorkerProof): Promise<SubstrateWorker | undefined> {
    if (typeof name !== "string" || name.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) throw new Error("Invalid Substrate Worker name");
    return this.read("GetWorker", { worker: { name } }, undefined, signal, proof);
  }
  /** Preserve the Actor scope through tenants' read-only provenance relays. */
  async getWorkerForActor(name: string, proof: AxActorWorkerProof, signal?: AbortSignal): Promise<SubstrateWorker | undefined> {
    validateAxTaskRef(proof.actor);
    if (!isNonZeroAxUuid(proof.actorUid) || !isNonZeroAxUuid(proof.actorTemplateUid) || !isNonZeroAxUuid(proof.workerPodUid)) {
      throw new Error("Invalid Substrate Actor worker proof");
    }
    return this.getWorker(name, signal, proof);
  }
  private async read<T>(method: string, request: unknown, ref?: AxTaskRef, signal?: AbortSignal, proof?: AxActorWorkerProof): Promise<T | undefined> {
    if (ref) validateAxTaskRef(ref);
    const metadata = new grpc.Metadata();
    if (proof) {
      metadata.set("x-dev-agent-atespace", proof.actor.atespace);
      metadata.set("x-dev-agent-actor", proof.actor.name);
      metadata.set("x-dev-agent-actor-uid", proof.actorUid);
      metadata.set("x-dev-agent-template-uid", proof.actorTemplateUid);
      metadata.set("x-dev-agent-worker-pod-uid", proof.workerPodUid);
    }
    if (this.options.tokenFile) {
      const token = readFileSync(this.options.tokenFile, "utf8").trim();
      if (!token || Buffer.byteLength(token) > 64 * 1024 || /[\x00-\x20\x7f]/.test(token)) throw new Error("Invalid Substrate provenance credential");
      metadata.set("authorization", `Bearer ${token}`);
    }
    try { return await unaryRpc<T>(this.client, this.service[method]!, request, { timeoutMs: this.timeoutMs, metadata, signal }); }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === grpc.status.NOT_FOUND) return undefined;
      // Control-plane errors can contain its environment. Keep a fixed code.
      throw new Error("Substrate provenance read failed");
    }
  }
}
