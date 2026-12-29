import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { PROJECT_TOOL_PREPARE_TIMEOUT_MS } from "../project-tools.ts";
import { unaryRpc } from "../transport/grpc.ts";

export interface SubstrateRef { atespace: string; name: string; }
export interface SubstrateMetadata extends SubstrateRef {
  uid: string;
  version: string;
  deleteTime?: { seconds: string; nanos: number };
}

type Selector = { matchLabels: Record<string, string> };
interface ActorSpec {
  metadata: SubstrateRef;
  actorTemplate: SubstrateRef;
  workerSelector?: Selector;
  sourceTag?: SubstrateRef;
}

export interface SubstrateSnapshot {
  uuid: string;
  generation: number;
  owner: number;
  fidelity: number;
  actorTemplateUid?: string;
  durableSnapshot?: { state: number };
}

export interface SubstrateTag {
  metadata: SubstrateMetadata;
  sourceActor: SubstrateRef;
  scope: number;
  status?: { actorTemplateUid: string; sourceActorUid?: string; snapshot?: SubstrateSnapshot };
}

export interface SubstrateActor extends ActorSpec {
  metadata: SubstrateMetadata;
  status: {
    state: number;
    assignedNode: string;
    snapshots?: SubstrateSnapshot[];
    lastAssignedGeneration?: number;
    workerAssignment?: { workerPod: string; workerPodUid: string; workerPool: string; workerNamespace: string; worker?: SubstrateRef; actorActivationUid?: string };
  };
}

interface SubstrateVolume {
  name: string;
  durableDir?: Record<string, never>;
  image?: { reference: string };
  systemInfo?: { dataSources: Array<
    { trustBundle: { names: string[]; path: string }; actorMetadata?: never }
    | { actorMetadata: { items: Array<{ field: number; path: string }> }; trustBundle?: never }
  > };
}

interface SubstrateContainer {
  name: string;
  image: string;
  command?: string[];
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  volumeMounts?: Array<{ name: string; mountPath: string }>;
  securityContext?: {
    capabilities: { add?: string[]; drop?: string[] };
    runAsUser?: number;
    runAsGroup?: number;
    supplementalGroups?: number[];
  };
}

export interface SubstrateActorTemplateSpec {
  metadata: SubstrateRef;
  workerSelector?: Selector;
  containers: SubstrateContainer[];
  volumes?: SubstrateVolume[];
  snapshotConfig?: { preferredFidelity: number; goldenSnapshotConfig: { mode: number } };
  resources?: { limits: { cpuMillicores?: string; memoryBytes?: string } };
}

export interface SubstrateActorTemplate extends SubstrateActorTemplateSpec { metadata: SubstrateMetadata; }

type Ports = { all: Record<string, never>; numbers?: never } | { numbers: number[]; all?: never };
type Hosts = { hostnames: string[]; ports?: Ports };
type CredentialHeader = { header: string; prefix?: string } & (
  { credentialUri: string; actorJwt?: never } |
  { actorJwt: { audiences: string[]; expirationSeconds?: string }; credentialUri?: never }
);
type HttpRule = Hosts & { effects?: { replaceHeaders: CredentialHeader[] } };

export type SubstrateEgressRule =
  | { http: HttpRule; https?: never; tlsPassthrough?: never }
  | { https: HttpRule & { tlsEffects?: Record<string, never> }; http?: never; tlsPassthrough?: never }
  | { tlsPassthrough: Hosts; http?: never; https?: never };

export interface SubstrateEgressPolicy { metadata: SubstrateMetadata; rules: SubstrateEgressRule[]; }
export interface SubstrateResumeResult { actor: SubstrateActor; resumed: boolean; }

interface SubstrateControlOptions {
  address: string;
  insecure?: boolean;
  rpcTimeoutMs?: number;
  caFile?: string;
  certFile?: string;
  keyFile?: string;
  tokenFile?: string;
  authority?: string;
}

export class SubstrateControlError extends Error {
  constructor(readonly method: string, readonly code: grpc.status) {
    super(`Substrate ${method} failed (${grpc.status[code] ?? code})`);
    this.name = "SubstrateControlError";
  }
}

const resourceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxVersion = 9_223_372_036_854_775_807n;
const defaultPolicy = "default";
const actorRunning = 2;
const privateTagScope = 1;
const tagSnapshotOwner = 2;
const volumeOnly = 1;
const rootfs = 2;
const actorSuspended = 4;
const durableSynchronously = 1;
const ownSnapshot = 1;
const durableCompleted = 2;

function objectRef({ atespace, name }: SubstrateRef): SubstrateRef {
  if (!resourceName.test(atespace) || !resourceName.test(name)) throw new Error("Invalid Substrate resource reference");
  return { atespace, name };
}

function resourceVersion({ uid, version }: SubstrateMetadata, message: string): { uid: string; version: string } {
  if (!uuid.test(uid) || typeof version !== "string" || !/^[1-9][0-9]{0,18}$/.test(version) || BigInt(version) > maxVersion) {
    throw new Error(message);
  }
  return { uid, version };
}

function deletionOptions(identity: SubstrateMetadata): { uid: string; version: string } {
  return resourceVersion(identity, "Substrate deletion requires a UID and positive int64 version");
}

export function loadSubstrateControlServiceDefinition(): grpc.ServiceDefinition {
  const filename = fileURLToPath(new URL("./control.proto", import.meta.url));
  return loadSync(filename, { defaults: true, longs: String })["substrate.ateapi.v1.Control"] as grpc.ServiceDefinition;
}

export class SubstrateControlClient {
  private readonly client: grpc.Client;
  private readonly service = loadSubstrateControlServiceDefinition();
  private readonly timeoutMs: number;
  private readonly shutdown = new AbortController();

  constructor(private readonly options: SubstrateControlOptions) {
    this.timeoutMs = options.rpcTimeoutMs ?? 30_000;
    if (!options.address.trim() || !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("Invalid Substrate Control connection");
    }
    if (options.insecure && (options.caFile || options.certFile || options.keyFile || options.authority)) {
      throw new Error("Substrate plaintext channel cannot use TLS options");
    }
    if (Boolean(options.certFile) !== Boolean(options.keyFile)) throw new Error("Substrate mTLS requires a certificate and key");
    const read = (file?: string) => file ? readFileSync(file) : undefined;
    const credentials = options.insecure ? grpc.credentials.createInsecure()
      : grpc.credentials.createSsl(read(options.caFile), read(options.keyFile), read(options.certFile));
    const channelOptions = options.authority ? {
      "grpc.ssl_target_name_override": options.authority, "grpc.default_authority": options.authority,
    } : undefined;
    const Control = grpc.makeGenericClientConstructor(this.service, "Control");
    this.client = new Control(options.address, credentials, channelOptions);
  }

  close(): void {
    this.shutdown.abort();
    this.client.close();
  }

  async singleAtespace(): Promise<string | undefined> {
    const page = await this.call<{ atespaces: { metadata?: SubstrateMetadata }[]; nextPageToken: string }>(
      "ListAtespaces", { options: { pageSize: 2 } },
    );
    // Even a one-item page is ambiguous when more results are available.
    if (page.nextPageToken || page.atespaces.length !== 1) return;
    const space = page.atespaces[0]?.metadata;
    if (space && !space.deleteTime && resourceName.test(space.name)) return space.name;
  }

  createActorTemplate(template: SubstrateActorTemplateSpec, signal?: AbortSignal): Promise<SubstrateActorTemplate> {
    return this.call("CreateActorTemplate", { actorTemplate: { ...template, metadata: objectRef(template.metadata) } }, signal);
  }

  getActorTemplate(ref: SubstrateRef, signal?: AbortSignal): Promise<SubstrateActorTemplate | undefined> {
    return this.read("GetActorTemplate", { actorTemplate: objectRef(ref) }, signal);
  }

  deleteActorTemplate(template: SubstrateMetadata, signal?: AbortSignal): Promise<SubstrateActorTemplate> {
    return this.call("DeleteActorTemplate", { actorTemplate: objectRef(template), options: deletionOptions(template) }, signal);
  }

  createActor(actor: ActorSpec, signal?: AbortSignal): Promise<SubstrateActor> {
    return this.call("CreateActor", {
      actor: {
        ...actor, metadata: objectRef(actor.metadata), actorTemplate: objectRef(actor.actorTemplate),
        ...(actor.sourceTag && { sourceTag: objectRef(actor.sourceTag) }),
      },
    }, signal);
  }

  getActor(ref: SubstrateRef, signal?: AbortSignal): Promise<SubstrateActor | undefined> {
    return this.read("GetActor", { actor: objectRef(ref) }, signal);
  }

  createActorEgressPolicy(ref: SubstrateRef, rules: readonly SubstrateEgressRule[], signal?: AbortSignal): Promise<SubstrateEgressPolicy> {
    const actor = objectRef(ref);
    return this.call("CreateActorEgressPolicy", {
      actor, egressPolicy: { metadata: { atespace: actor.atespace, name: defaultPolicy }, rules },
    }, signal);
  }

  getActorEgressPolicy(ref: SubstrateRef, signal?: AbortSignal): Promise<SubstrateEgressPolicy | undefined> {
    return this.read("GetActorEgressPolicy", { actor: objectRef(ref), name: defaultPolicy }, signal);
  }

  /** The caller holds the Actor handoff fence; native replacement guards the policy revision. */
  async replaceSuspendedActorEgressPolicy(identity: SubstrateMetadata, expectedPolicy: SubstrateMetadata,
    rules: readonly SubstrateEgressRule[], signal?: AbortSignal): Promise<SubstrateEgressPolicy> {
    const actor = objectRef(identity);
    const expected = resourceVersion(identity, "Substrate rotation requires the original Actor UID and version");
    const previous = resourceVersion(expectedPolicy, "Substrate rotation requires the original policy UID and version");
    if (expectedPolicy.atespace !== actor.atespace || expectedPolicy.name !== defaultPolicy) {
      throw new Error("Substrate rotation requires the Actor's default policy");
    }

    const assertSuspended = async () => {
      const current = await this.getActor(actor, signal);
      if (current?.metadata?.uid !== expected.uid || current.metadata.version !== expected.version ||
          current.status?.state !== actorSuspended || current.status.workerAssignment?.workerPodUid) {
        throw new Error("Substrate rotation requires the same suspended Actor");
      }
    };
    await assertSuspended();
    signal?.throwIfAborted();
    const policy = await this.call<SubstrateEgressPolicy>("UpdateActorEgressPolicy", {
      actor, egressPolicy: { metadata: { atespace: actor.atespace, name: defaultPolicy, ...previous }, rules },
    }, signal);
    const committed = resourceVersion(policy.metadata, "Substrate policy rotation was not confirmed");
    if (policy.metadata.atespace !== actor.atespace || policy.metadata.name !== defaultPolicy ||
        committed.uid !== previous.uid || BigInt(committed.version) <= BigInt(previous.version)) {
      throw new Error("Substrate policy rotation was not confirmed");
    }
    await assertSuspended();
    return policy;
  }

  /** We use the v1.0-compatible name-only reference. Never recreate a deleted Actor under the same name. */
  resumeActor(ref: SubstrateRef, signal?: AbortSignal, purpose?: "project-tool"): Promise<SubstrateResumeResult> {
    // A cold Restore waits for image pulls and unpacking. Respect any
    // caller-specified RPC limit and the task's (possibly shorter) lifetime.
    const scope = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    const timeoutMs = purpose === "project-tool"
      ? Math.min(this.options.rpcTimeoutMs ?? PROJECT_TOOL_PREPARE_TIMEOUT_MS, PROJECT_TOOL_PREPARE_TIMEOUT_MS)
      : this.options.rpcTimeoutMs ?? 300_000;
    return this.call("ResumeActor", { actor: objectRef(ref) }, scope, timeoutMs);
  }

  /** The allocated actor name may never be reused. We send no suspend preconditions. */
  async checkpointActor(identity: SubstrateRef & { uid: string }, signal?: AbortSignal): Promise<SubstrateActor> {
    if (!uuid.test(identity.uid)) throw new Error("A Substrate Actor UID is required");
    const current = await this.getActor(identity, signal);
    if (!current || current.metadata?.uid !== identity.uid) throw new Error("Substrate Actor identity changed before suspend");
    let saved = current;
    if (current.status?.state === actorRunning) {
      ({ actor: saved } = await this.call<{ actor: SubstrateActor }>("SuspendActor", {
        actor: objectRef(identity), options: { mode: durableSynchronously },
      // Uploading the durable volume snapshot can outlive the ordinary 30s RPC budget.
      }, signal, this.options.rpcTimeoutMs ?? 300_000));
    }
    // A successful RPC also returns an already suspended Actor whose upload may still be pending.
    const checkpoint = saved?.status?.snapshots?.find(snapshot => snapshot.generation === saved.status.lastAssignedGeneration);
    if (saved?.metadata?.uid !== identity.uid || saved.metadata.name !== identity.name || saved.metadata.atespace !== identity.atespace ||
      saved.status?.state !== actorSuspended || saved.status.workerAssignment?.workerPodUid || !checkpoint?.uuid ||
      checkpoint.owner !== ownSnapshot || checkpoint.generation <= 0 || checkpoint.durableSnapshot?.state !== durableCompleted) {
      throw new Error("Substrate Actor durable checkpoint was not confirmed");
    }
    return saved;
  }

  /**
   * Only the exclusive owner of a stateless review may discard its sandbox.
   * Never retry a name-only request against a later assignment, even
   * when the physical Actor UID is unchanged.
   */
  async revertStatelessReview(identity: SubstrateMetadata, template: SubstrateRef, signal?: AbortSignal): Promise<SubstrateActor> {
    const expected = resourceVersion(identity, "Review reset requires the original Actor UID and version");
    const sameReview = (actor?: SubstrateActor): actor is SubstrateActor => Boolean(
      actor?.metadata?.uid === expected.uid && actor.metadata.atespace === identity.atespace && actor.metadata.name === identity.name &&
      actor.actorTemplate?.name === template.name && actor.actorTemplate.atespace === template.atespace &&
      !actor.sourceTag && !actor.status?.snapshots?.length && !actor.status?.lastAssignedGeneration);
    const current = await this.getActor(identity, signal);
    if (!sameReview(current) || current.metadata.version !== expected.version || current.status?.state !== actorRunning) {
      throw new Error("Stateless review requires the original running Actor without snapshots");
    }
    signal?.throwIfAborted();
    const { actor } = await this.call<{ actor: SubstrateActor }>("RevertActor", { actor: objectRef(identity) }, signal);
    if (!sameReview(actor) || actor.status?.state !== actorSuspended || actor.status.workerAssignment || actor.status.assignedNode ||
      BigInt(resourceVersion(actor.metadata, "Review reset requires a version").version) <= BigInt(expected.version)) {
      throw new Error("Stateless review reset was not confirmed");
    }
    return actor;
  }

  async startActor(identity: SubstrateMetadata, rules: readonly SubstrateEgressRule[], signal?: AbortSignal,
    purpose?: "project-tool"): Promise<SubstrateResumeResult> {
    const actor = await this.getActor(identity, signal);
    if (!actor || actor.metadata.uid !== identity.uid) throw new Error("Substrate Actor identity changed before start");
    const { metadata } = await this.createActorEgressPolicy(identity, rules, signal);
    if (!metadata || metadata.atespace !== identity.atespace || metadata.name !== defaultPolicy ||
      !uuid.test(metadata.uid) || !/^[1-9][0-9]*$/.test(metadata.version)) {
      throw new Error("Substrate Actor egress policy creation was not confirmed");
    }
    const result = await this.resumeActor(identity, signal, purpose);
    if (result.actor.metadata.uid !== identity.uid) throw new Error("Substrate Actor identity changed during start");
    return result;
  }

  getTag(ref: SubstrateRef, signal?: AbortSignal): Promise<SubstrateTag | undefined> {
    return this.read("GetTag", { tag: objectRef(ref) }, signal);
  }

  createPrivateVolumeTag(ref: SubstrateRef, identity: SubstrateRef & { uid: string },
    templateUid: string, signal?: AbortSignal): Promise<SubstrateTag> {
    return this.createPrivateTag(ref, identity, templateUid, volumeOnly, signal);
  }

  createPrivateRootfsTag(ref: SubstrateRef, identity: SubstrateRef & { uid: string },
    templateUid: string, signal?: AbortSignal): Promise<SubstrateTag> {
    return this.createPrivateTag(ref, identity, templateUid, rootfs, signal);
  }

  /** The source's allocated name must remain reserved while the private copy is published. */
  private async createPrivateTag(ref: SubstrateRef, identity: SubstrateRef & { uid: string },
    templateUid: string, fidelity: typeof rootfs | typeof volumeOnly, signal?: AbortSignal): Promise<SubstrateTag> {
    const metadata = objectRef(ref);
    const sourceActor = objectRef(identity);
    if (metadata.atespace !== sourceActor.atespace || !uuid.test(identity.uid) || !uuid.test(templateUid)) {
      throw new Error("Invalid private Substrate Tag identity");
    }
    const actor = await this.getActor(identity, signal);
    const checkpoint = actor?.status?.snapshots?.find(snapshot => snapshot.generation === actor.status.lastAssignedGeneration);
    if (actor?.metadata?.uid !== identity.uid || actor.status?.state !== actorSuspended || actor.status.workerAssignment?.workerPodUid
      || !checkpoint?.uuid || checkpoint.owner !== ownSnapshot || checkpoint.fidelity !== fidelity
      || checkpoint.actorTemplateUid !== templateUid || checkpoint.durableSnapshot?.state !== durableCompleted) {
      throw new Error(`Private Tag requires the original durable ${fidelity === rootfs ? "ROOTFS" : "volume"} checkpoint`);
    }
    const tag = await this.call<SubstrateTag>("CreateTag", { tag: { metadata, sourceActor, scope: privateTagScope } }, signal);
    const saved = tag?.status?.snapshot;
    // Stock Substrate stores the template UID on TagStatus, and omits it from the copied Snapshot.
    if (tag?.metadata?.atespace !== metadata.atespace || tag.metadata.name !== metadata.name || !uuid.test(tag.metadata.uid) || tag.metadata.deleteTime
      || tag.scope !== privateTagScope || tag.sourceActor?.name !== sourceActor.name || tag.sourceActor.atespace !== sourceActor.atespace
      || tag.status?.actorTemplateUid !== templateUid || (tag.status.sourceActorUid && tag.status.sourceActorUid !== identity.uid)
      || saved?.owner !== tagSnapshotOwner || saved.fidelity !== fidelity
      || (saved.actorTemplateUid && saved.actorTemplateUid !== templateUid) || saved.durableSnapshot?.state !== durableCompleted) {
      throw new Error("Private Substrate Tag copy was not confirmed");
    }
    return tag;
  }

  deleteTag(tag: SubstrateMetadata, signal?: AbortSignal): Promise<SubstrateTag> {
    return this.call("DeleteTag", { tag: objectRef(tag), options: deletionOptions(tag) }, signal);
  }

  deleteActor(actor: SubstrateMetadata, signal?: AbortSignal): Promise<SubstrateActor> {
    return this.call("DeleteActor", { actor: objectRef(actor), options: deletionOptions(actor) }, signal);
  }

  private async read<T>(method: string, request: unknown, signal?: AbortSignal): Promise<T | undefined> {
    try { return await this.call<T>(method, request, signal); }
    catch (error) {
      if (error instanceof SubstrateControlError && error.code === grpc.status.NOT_FOUND) return undefined;
      throw error;
    }
  }

  private async call<T>(method: string, request: unknown, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<T> {
    signal?.throwIfAborted();
    const metadata = new grpc.Metadata();
    if (this.options.tokenFile) {
      const token = readFileSync(this.options.tokenFile, "utf8").trim();
      if (!token || Buffer.byteLength(token) > 64 * 1024 || /[^\x21-\x7e]/.test(token)) {
        throw new Error("Invalid Substrate Control credential");
      }
      metadata.set("authorization", `Bearer ${token}`);
    }
    try {
      return await unaryRpc<T>(this.client, this.service[method]!, request, { timeoutMs, metadata, signal });
    } catch (error) {
      signal?.throwIfAborted();
      const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "number"
        ? error.code : grpc.status.UNKNOWN;
      throw new SubstrateControlError(method, code);
    }
  }
}
