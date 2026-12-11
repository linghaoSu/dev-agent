import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { validateAxTaskRef, type AxTaskRef } from "./client.ts";
import { unaryRpc } from "../transport/grpc.ts";

const CACHE_ATESPACE = "dev-agent-cache";
const PRIVATE = 1;
const DATA = 2;
const RESUMING = 1;
const RUNNING = 2;
const SUSPENDED = 4;
const DEFAULT_PUBLISH_TIMEOUT_MS = 5 * 60_000;

type Identity = AxTaskRef & { uid: string };
interface Snapshot { snapshotUri: string; contentScope: number; }
interface Tag {
  metadata?: Identity;
  scope?: number;
  sourceActor?: AxTaskRef;
  status?: { snapshot?: Snapshot; actorTemplateUid: string; storageLocation: string; sourceActorUid: string };
}
interface Actor {
  metadata?: Identity;
  actorTemplate?: AxTaskRef;
  sourceTag?: AxTaskRef;
  status?: { state: number; externalSnapshot?: Snapshot; currentActorTemplateUid: string; workerAssignment?: { workerPodUid: string } };
}
interface CacheActorTemplate {
  metadata?: Identity;
  containers: Array<{ name: string; volumeMounts: Array<{ name: string; mountPath: string }> }>;
  volumes: Array<{ name: string; durableDir?: object | null }>;
  snapshotsConfig?: { onPause: number; onCommit: number; onResume?: { fromData: number }; storageLocation: string };
}
export interface CacheGenerationPublication {
  actor: Identity;
  tagName: string;
  snapshotDigest: string;
}
export type CacheGenerationPublicationState =
  | { status: "absent" }
  | { status: "pending" | "published"; tag: Identity };
export interface CacheCloneReceipt {
  actor: Identity;
  source: Identity;
  snapshotDigest: string;
}
export type CacheCloneCreateState =
  | { status: "absent" }
  | { status: "created"; receipt: CacheCloneReceipt };

/** Only raised before the CreateTag transport is invoked. */
export class CachePublicationNotSentError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Substrate cache publication preflight failed", { cause });
  }
}

class MissingCacheActorError extends Error {
  constructor() { super("Substrate cache GetActor unconfirmed"); }
}

class MissingCacheTagError extends Error {
  constructor() { super("Substrate cache GetTag unconfirmed"); }
}

type ReadyClone = { actor: Identity; workerPodUid: string };

export type CacheCloneRestoreState =
  | ({ phase: "running" } & ReadyClone)
  | { phase: "resuming"; workerPodUid: string }
  | { phase: "suspended" }
  | { phase: "unconfirmed" };

interface Options {
  address: string;
  template: Identity;
  snapshotPrefix: string;
  timeoutMs?: number;
  /** Budget for copying the reserved DATA snapshot during CreateTag. */
  publishTimeoutMs?: number;
  caFile?: string;
  tokenFile?: string;
  authority?: string;
  insecure?: boolean;
}

export function loadSubstrateCacheServiceDefinition(): grpc.ServiceDefinition {
  const schema = fileURLToPath(new URL("./substrate-cache.proto", import.meta.url));
  return loadSync(schema, { defaults: true })["ateapi.Control"] as grpc.ServiceDefinition;
}

function refInCacheSpace(name: string): AxTaskRef {
  const ref = { name, atespace: CACHE_ATESPACE };
  validateAxTaskRef(ref);
  return ref;
}

function sameRef(actual: AxTaskRef | undefined, expected: AxTaskRef): boolean {
  return actual?.name === expected.name && actual.atespace === expected.atespace;
}

function dataSnapshotDigest(snapshot: Snapshot | undefined, prefix: string): string | undefined {
  if (snapshot?.contentScope !== DATA || !snapshot.snapshotUri.startsWith(prefix) || snapshot.snapshotUri.length <= prefix.length) return undefined;
  return createHash("sha256").update(snapshot.snapshotUri).digest("hex");
}

/** Internal adapter only. The caller reserves a unique Actor name, holds a
 * catalog reader lease that protects the original tag and approved template
 * from deletion or replacement, and persists the create receipt before restore. An
 * unconfirmed mutation requires inspection, never an automatic replay. */
export class AxSubstrateCacheClient {
  private readonly service = loadSubstrateCacheServiceDefinition();
  private readonly client: grpc.Client;
  private readonly timeoutMs: number;
  private readonly publishTimeoutMs: number;
  private readonly template: Identity;

  constructor(private readonly options: Options) {
    const { template, address, snapshotPrefix, caFile, authority, tokenFile, insecure } = options;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.publishTimeoutMs = options.publishTimeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS;
    if (!address.trim() || !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0 ||
        !Number.isSafeInteger(this.publishTimeoutMs) || this.publishTimeoutMs <= 0 ||
        !sameRef(template, refInCacheSpace(template.name)) || !/^tool-cache-v1-[0-9a-f]{40}$/.test(template.name) || !template.uid ||
        !/^s3:\/\/[a-z0-9][a-z0-9.-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/dev-agent-tool-cache\/$/.test(snapshotPrefix) ||
        (insecure && (!/^127\.0\.0\.1:[0-9]+$/.test(address) || tokenFile || caFile || authority))) throw new Error("Invalid Substrate cache connection or profile");
    this.template = { ...refInCacheSpace(template.name), uid: template.uid };
    const credentials = insecure ? grpc.credentials.createInsecure() : grpc.credentials.createSsl(caFile ? readFileSync(caFile) : undefined);
    const Client = grpc.makeGenericClientConstructor(this.service, "Control");
    this.client = new Client(address, credentials,
      authority ? { "grpc.ssl_target_name_override": authority, "grpc.default_authority": authority } : undefined);
  }

  close(): void { this.client.close(); }

  async createClone(actorName: string, source: Identity, signal?: AbortSignal): Promise<CacheCloneReceipt> {
    const actorRef = refInCacheSpace(actorName);
    const snapshotDigest = await this.readSource(source, signal);
    const actor = await this.rpc<Actor>("CreateActor", { actor: { metadata: actorRef,
      actorTemplate: refInCacheSpace(this.template.name), sourceTag: refInCacheSpace(source.name) } }, signal);
    return this.createdCloneReceipt(actor, actorRef, source, snapshotDigest);
  }

  /** Look up a create whose reply was lost. The caller must still hold the
   * original catalog reader lease and exclusive reservation for this name.
   * Absence proves only that this read found no Actor. The caller must
   * confirm the original create has ended before releasing either claim. */
  async inspectCreatedClone(actorName: string, source: Identity, signal?: AbortSignal): Promise<CacheCloneCreateState> {
    const actorRef = refInCacheSpace(actorName);
    const snapshotDigest = await this.readSource(source, signal);
    try {
      const actor = await this.rpc<Actor>("GetActor", { actor: actorRef }, signal);
      return { status: "created", receipt: this.createdCloneReceipt(actor, actorRef, source, snapshotDigest) };
    } catch (error) {
      if (error instanceof MissingCacheActorError) return { status: "absent" };
      throw error;
    }
  }

  private createdCloneReceipt(actor: Actor, actorRef: AxTaskRef, source: Identity, snapshotDigest: string): CacheCloneReceipt {
    this.verifyClone(actor, actorRef, source, snapshotDigest);
    if (actor.status?.state !== SUSPENDED) throw new Error("Substrate cache clone is not suspended");
    return { actor: { ...actorRef, uid: actor.metadata!.uid }, source: { ...source }, snapshotDigest };
  }

  async restoreClone(receipt: CacheCloneReceipt, signal?: AbortSignal): Promise<ReadyClone> {
    const actor = await this.readClone(receipt, signal);
    if (actor.status?.state === SUSPENDED) return this.resumeClone(receipt, signal);
    const ready = this.readyClone(actor, receipt);
    if (!ready) throw new Error("Substrate cache clone readiness unconfirmed");
    return ready;
  }

  async inspectRestoredClone(receipt: CacheCloneReceipt, signal?: AbortSignal): Promise<CacheCloneRestoreState> {
    const actor = await this.readClone(receipt, signal);
    const ready = this.readyClone(actor, receipt);
    if (ready) return { phase: "running", ...ready };
    if (actor.status?.state === SUSPENDED) return { phase: "suspended" };
    const workerPodUid = actor.status?.workerAssignment?.workerPodUid;
    if (actor.status?.state === RESUMING && workerPodUid) return { phase: "resuming", workerPodUid };
    return { phase: "unconfirmed" };
  }

  /** The caller must confirm its prior request ended while keeping ownership
   * of the Actor name and catalog lease. Substrate revalidates the persisted
   * assignment under its lifecycle lease before continuing the same Actor. */
  async continueRestoreClone(receipt: CacheCloneReceipt, expectedWorkerPodUid: string, signal?: AbortSignal): Promise<ReadyClone> {
    const actor = await this.readClone(receipt, signal);
    if (!expectedWorkerPodUid || actor.status?.workerAssignment?.workerPodUid !== expectedWorkerPodUid) {
      throw new Error("Substrate cache clone restore assignment changed");
    }
    const ready = this.readyClone(actor, receipt);
    if (ready) return ready;
    if (actor.status?.state !== RESUMING) throw new Error("Substrate cache clone readiness unconfirmed");
    return this.resumeClone(receipt, signal, expectedWorkerPodUid);
  }

  private async resumeClone(receipt: CacheCloneReceipt, signal?: AbortSignal, expectedWorkerPodUid?: string): Promise<ReadyClone> {
    const ref = refInCacheSpace(receipt.actor.name);
    const response = await this.rpc<{ actor: Actor }>("ResumeActor", { actor: ref }, signal);
    const actor = response?.actor;
    this.verifyClone(actor, receipt.actor, receipt.source, receipt.snapshotDigest);
    const ready = actor && this.readyClone(actor, receipt);
    if (!ready || (expectedWorkerPodUid && ready.workerPodUid !== expectedWorkerPodUid)) {
      throw new Error("Substrate cache clone readiness unconfirmed");
    }
    return ready;
  }

  get templateIdentity(): Identity {
    return { ...this.template };
  }

  /** Checks the stopped producer's ATE provenance. The caller checks cache
   * contents and quiesces the writer before suspending, then keeps the exclusive
   * publication lease over this Actor and reserved tag name through readback. */
  async inspectPublishableSnapshot(actor: Identity, signal?: AbortSignal): Promise<string> {
    const ref = refInCacheSpace(actor.name);
    refInCacheSpace(actor.uid);
    if (!sameRef(actor, ref)) throw new Error("Invalid Substrate cache producer identity");
    const templateRef = refInCacheSpace(this.template.name);
    const template = await this.rpc<CacheActorTemplate>("GetActorTemplate", { actorTemplate: templateRef }, signal);
    const [container] = template.containers;
    const [volume] = template.volumes;
    const [mount] = container?.volumeMounts ?? [];
    const config = template.snapshotsConfig;
    if (!sameRef(template.metadata, templateRef) || template.metadata?.uid !== this.template.uid ||
        template.containers.length !== 1 || container?.name !== "guest" || container.volumeMounts.length !== 1 ||
        template.volumes.length !== 1 || volume?.name !== "cache" || !volume.durableDir ||
        mount?.name !== "cache" || mount.mountPath !== "/workspace/cache" ||
        config?.onPause !== DATA || config.onCommit !== DATA || config.onResume?.fromData !== 1 ||
        config.storageLocation !== this.options.snapshotPrefix) throw new Error("Substrate cache producer template mismatch");
    const current = await this.rpc<Actor>("GetActor", { actor: ref }, signal);
    const prefix = `${this.options.snapshotPrefix}atespaces/${CACHE_ATESPACE}/actors/${actor.uid}/snapshots/`;
    const snapshot = current.status?.externalSnapshot;
    const suffix = snapshot?.snapshotUri.slice(prefix.length) ?? "";
    const digest = dataSnapshotDigest(snapshot, prefix);
    if (!sameRef(current.metadata, ref) || current.metadata?.uid !== actor.uid ||
        !sameRef(current.actorTemplate, templateRef) || current.status?.currentActorTemplateUid !== this.template.uid ||
        current.status.state !== SUSPENDED || !digest || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(suffix)) {
      throw new Error("Substrate cache producer has no confirmed owned DATA snapshot");
    }
    return digest;
  }

  async publishGeneration(publication: CacheGenerationPublication, signal?: AbortSignal): Promise<Identity> {
    const tag = refInCacheSpace(publication.tagName);
    try {
      await this.verifyPublicationSource(publication, signal);
      signal?.throwIfAborted();
    } catch (error) {
      throw new CachePublicationNotSentError(error);
    }
    const created = await this.rpc<Tag>("CreateTag", { tag: {
      metadata: tag, scope: PRIVATE, sourceActor: refInCacheSpace(publication.actor.name),
    } }, signal);
    const expected = this.verifyPublicationTag(created, tag, publication.actor);
    this.verifyPublicationSnapshot(created, expected);
    const ready = await this.inspectPublishedGeneration(publication, signal);
    if (ready.uid !== expected.uid) throw new Error("Substrate cache published Tag identity changed");
    return ready;
  }

  async inspectTagName(tagName: string, signal?: AbortSignal): Promise<string | undefined> {
    const ref = refInCacheSpace(tagName);
    try {
      const tag = await this.rpc<Tag>("GetTag", { tag: ref }, signal);
      if (!sameRef(tag.metadata, ref) || !tag.metadata?.uid) throw new Error("Invalid reserved Tag lookup");
      return refInCacheSpace(tag.metadata.uid).name;
    } catch (error) {
      if (error instanceof MissingCacheTagError) return;
      throw error;
    }
  }

  /** Read-only reconciliation at the original reserved name. Absent and
   * pending observations do not establish that the original copy has ended. */
  async inspectPublication(publication: CacheGenerationPublication, signal?: AbortSignal): Promise<CacheGenerationPublicationState> {
    const ref = refInCacheSpace(publication.tagName);
    let stored: Tag;
    try {
      stored = await this.rpc<Tag>("GetTag", { tag: ref }, signal);
    } catch (error) {
      if (!(error instanceof MissingCacheTagError)) throw error;
      await this.verifyPublicationSource(publication, signal);
      return { status: "absent" };
    }
    const tag = this.verifyPublicationTag(stored, ref, publication.actor);
    const snapshot = stored.status?.snapshot;
    const status = snapshot ? "published" : "pending";
    if (snapshot) this.verifyPublicationSnapshot(stored, tag);
    await this.verifyPublicationSource(publication, signal);
    return { status, tag };
  }

  /** Only a materialized, verified private DATA generation is usable. */
  async inspectPublishedGeneration(publication: CacheGenerationPublication, signal?: AbortSignal): Promise<Identity> {
    const state = await this.inspectPublication(publication, signal);
    if (state.status !== "published") throw new Error("Substrate cache generation is not a confirmed private DATA Tag");
    return state.tag;
  }

  private async verifyPublicationSource(publication: CacheGenerationPublication, signal?: AbortSignal): Promise<void> {
    if (await this.inspectPublishableSnapshot(publication.actor, signal) !== publication.snapshotDigest) {
      throw new Error("Substrate cache publication snapshot changed");
    }
  }

  private verifyPublicationTag(tag: Tag, ref: AxTaskRef, actor: Identity): Identity {
    const uid = tag.metadata?.uid ?? "";
    refInCacheSpace(uid);
    if (!sameRef(tag.metadata, ref) || tag.scope !== PRIVATE || !sameRef(tag.sourceActor, actor) ||
        tag.status?.sourceActorUid !== actor.uid || tag.status.actorTemplateUid !== this.template.uid ||
        tag.status.storageLocation !== this.options.snapshotPrefix) {
      throw new Error("Substrate cache generation is not a confirmed private DATA Tag");
    }
    return { ...ref, uid };
  }

  private verifyPublicationSnapshot(tag: Tag, identity: Identity): void {
    const copiedURI = `${this.options.snapshotPrefix}atespaces/${CACHE_ATESPACE}/tags/${identity.uid}`;
    if (tag.status?.snapshot?.contentScope !== DATA || tag.status.snapshot.snapshotUri !== copiedURI) {
      throw new Error("Substrate cache generation is not a confirmed private DATA Tag");
    }
  }

  private async readClone(receipt: CacheCloneReceipt, signal?: AbortSignal): Promise<Actor> {
    const ref = refInCacheSpace(receipt.actor.name);
    if (!sameRef(receipt.actor, ref) || !receipt.actor.uid ||
        await this.readSource(receipt.source, signal) !== receipt.snapshotDigest) throw new Error("Substrate cache clone receipt no longer matches source");
    const actor = await this.rpc<Actor>("GetActor", { actor: ref }, signal);
    this.verifyClone(actor, receipt.actor, receipt.source, receipt.snapshotDigest);
    return actor;
  }

  private readyClone(actor: Actor, receipt: CacheCloneReceipt): ReadyClone | undefined {
    const workerPodUid = actor.status?.workerAssignment?.workerPodUid;
    if (actor.status?.state === RUNNING && workerPodUid) return { actor: { ...receipt.actor }, workerPodUid };
  }

  private async readSource(source: Identity, signal?: AbortSignal): Promise<string> {
    const ref = refInCacheSpace(source.name);
    if (!sameRef(source, ref) || !source.uid) throw new Error("Invalid Substrate cache source identity");
    const tag = await this.rpc<Tag>("GetTag", { tag: ref }, signal);
    const digest = dataSnapshotDigest(tag.status?.snapshot, this.options.snapshotPrefix);
    if (!sameRef(tag.metadata, ref) || tag.metadata?.uid !== source.uid || tag.scope !== PRIVATE ||
        tag.status?.actorTemplateUid !== this.template.uid || !digest) throw new Error("Substrate cache source does not match private DATA generation");
    const templateRef = refInCacheSpace(this.template.name);
    const template = await this.rpc<{ metadata?: Identity }>("GetActorTemplate", { actorTemplate: templateRef }, signal);
    if (!sameRef(template?.metadata, templateRef) || template.metadata?.uid !== this.template.uid) {
      throw new Error("Substrate cache template identity changed");
    }
    return digest;
  }

  private verifyClone(actor: Actor | undefined, expected: AxTaskRef & { uid?: string }, source: Identity, digest: string): void {
    if (!actor || !sameRef(actor.metadata, expected) || !actor.metadata?.uid || (expected.uid && actor.metadata.uid !== expected.uid) ||
        !sameRef(actor.actorTemplate, this.template) || !sameRef(actor.sourceTag, source) || actor.status?.currentActorTemplateUid !== this.template.uid ||
        dataSnapshotDigest(actor.status?.externalSnapshot, this.options.snapshotPrefix) !== digest) throw new Error("Substrate cache clone provenance mismatch");
  }

  private async rpc<T>(method: "GetActor" | "GetActorTemplate" | "GetTag" | "CreateActor" | "CreateTag" | "ResumeActor", request: unknown, signal?: AbortSignal): Promise<T> {
    const metadata = new grpc.Metadata();
    if (this.options.tokenFile) {
      try {
        const contents = readFileSync(this.options.tokenFile, "utf8");
        if (Buffer.byteLength(contents) > 64 * 1024 || !/^[-A-Za-z0-9._~+/]+=*(?:\r?\n)?(?![\s\S])/.test(contents)) {
          throw new Error("Invalid bearer token");
        }
        metadata.set("authorization", `Bearer ${contents.trimEnd()}`);
      } catch {
        const error = new Error("Invalid Substrate cache credential");
        if (method === "CreateTag") throw new CachePublicationNotSentError(error);
        throw error;
      }
    }
    try {
      const timeoutMs = method === "CreateTag" ? this.publishTimeoutMs : this.timeoutMs;
      return await unaryRpc<T>(this.client, this.service[method]!, request, { timeoutMs, metadata, signal });
    } catch (error) {
      if (signal?.aborted) throw new DOMException("Substrate cache request aborted", "AbortError");
      if (typeof error === "object" && error !== null && "code" in error && error.code === grpc.status.NOT_FOUND) {
        if (method === "GetActor") throw new MissingCacheActorError();
        if (method === "GetTag") throw new MissingCacheTagError();
      }
      throw new Error(`Substrate cache ${method} unconfirmed`);
    }
  }
}
