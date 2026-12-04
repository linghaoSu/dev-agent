import { CachePublicationNotSentError, type CacheGenerationPublication, type CacheGenerationPublicationState } from "@ci-agent/runner/src/ax/substrate-cache.ts";

import type { AxHoverCacheKey, AxHoverCacheSource } from "./hover-ax-cache.ts";

export interface AxHoverCachePublicationInput {
  actor: AxHoverCacheSource;
  template: AxHoverCacheSource;
  snapshotDigest: string;
}

export type ConfirmedPublicationPhase = "ready" | "superseded" | "retiring" | "retired";

export interface AxHoverCachePublication {
  id: string;
  key: AxHoverCacheKey;
  owner: string;
  template: AxHoverCacheSource;
  request: CacheGenerationPublication;
  state: "reserved" | "dispatched" | "abandoned" | ConfirmedPublicationPhase;
  tagUid: string | null;
}

export type PublicationAbandonment =
  | { kind: "occupied"; evidenceId: string }
  | { kind: "quiesced"; evidenceId: string }
  | { kind: "not-sent"; evidenceId: "cancelled-before-send" | "preflight-failed" };

export interface AxHoverCachePublicationStore {
  /** Reads the original intent within the catalog scope. Any send still requires claimPublication. */
  findPublicationByOwner(owner: string): Promise<AxHoverCachePublication | undefined>;
  reservePublication(key: AxHoverCacheKey, owner: string, input: AxHoverCachePublicationInput): Promise<AxHoverCachePublication | undefined>;
  claimPublication(intent: AxHoverCachePublication): Promise<boolean>;
  publishConfirmed(intent: AxHoverCachePublication, tag: AxHoverCacheSource): Promise<AxHoverCachePublication | undefined>;
  abandonPublication(intent: AxHoverCachePublication, proof: PublicationAbandonment): Promise<boolean>;
}

interface PublicationClient {
  readonly templateIdentity: AxHoverCacheSource;
  inspectTagName(tagName: string, signal?: AbortSignal): Promise<string | undefined>;
  inspectPublication(request: CacheGenerationPublication, signal?: AbortSignal): Promise<CacheGenerationPublicationState>;
  publishGeneration(request: CacheGenerationPublication, signal?: AbortSignal): Promise<AxHoverCacheSource>;
}

type PublicationResult =
  | { status: "busy" | "unconfirmed" | "abandoned" }
  // This is a durable operation receipt. Only acquiring a reader exposes a Tag to clone.
  | { status: "recorded"; key: AxHoverCacheKey; generation: ConfirmedPublicationPhase; tagUid: string };

function recorded(intent: AxHoverCachePublication): PublicationResult | undefined {
  if (intent.state === "reserved" || intent.state === "dispatched" || intent.state === "abandoned") return;
  if (!intent.tagUid) throw new Error("Confirmed AX hover cache publication has no verified Tag UID");
  return { status: "recorded", key: intent.key, generation: intent.state, tagUid: intent.tagUid };
}

function checkedClient(intent: AxHoverCachePublication, client: PublicationClient) {
  const { template } = intent;
  const actual = client.templateIdentity;
  if (actual.atespace !== template.atespace || actual.name !== template.name || actual.uid !== template.uid) {
    throw new Error("AX hover cache client template differs from the durable publication intent");
  }
  return client;
}

/** The trusted caller owns the producer and must keep it suspended until the
 * original remote operation is independently known to have settled. */
export async function publishAxHoverCacheGeneration(
  store: AxHoverCachePublicationStore,
  key: AxHoverCacheKey,
  owner: string,
  input: AxHoverCachePublicationInput,
  clientFor: (template: AxHoverCacheSource) => PublicationClient,
  signal?: AbortSignal,
): Promise<PublicationResult> {
  signal?.throwIfAborted();
  const saved = await store.findPublicationByOwner(owner);
  if (saved && saved.key.projectId !== key.projectId) throw new Error("AX hover cache publication project differs from the durable owner intent");
  const intent = saved && saved.state !== "reserved" ? saved : await store.reservePublication(key, owner, input);
  if (!intent) return { status: "busy" };
  if (intent.state === "abandoned") return { status: "abandoned" };
  const receipt = recorded(intent);
  if (receipt) return receipt;
  const client = checkedClient(intent, clientFor(intent.template));
  let acknowledgedUid = intent.tagUid;
  if (intent.state === "reserved") {
    const occupiedUid = await client.inspectTagName(intent.request.tagName, signal);
    if (occupiedUid) {
      const saved = await store.abandonPublication(intent, { kind: "occupied", evidenceId: occupiedUid });
      return { status: saved ? "abandoned" : "unconfirmed" };
    }
    if (!await store.claimPublication(intent)) return { status: "unconfirmed" };
    if (signal?.aborted) {
      await store.abandonPublication(intent, { kind: "not-sent", evidenceId: "cancelled-before-send" });
      signal.throwIfAborted();
    }
    try {
      acknowledgedUid = (await client.publishGeneration(intent.request, signal)).uid;
    } catch (error) {
      if (error instanceof CachePublicationNotSentError) {
        await store.abandonPublication(intent, { kind: "not-sent", evidenceId: "preflight-failed" });
      }
      throw error;
    }
  }
  const observed = await client.inspectPublication(intent.request, signal);
  if (observed.status !== "published") return { status: "unconfirmed" };
  if (acknowledgedUid && observed.tag.uid !== acknowledgedUid) throw new Error("AX hover cache publication changed Tag UID");
  const committed = await store.publishConfirmed(intent, observed.tag);
  return (committed && recorded(committed)) ?? { status: "unconfirmed" };
}

/** Separate operator recovery. Evidence is proof the original request can no
 * longer create the Tag, supplied independently of an empty GetTag result. */
export async function abandonQuiescedAxHoverCachePublication(
  store: AxHoverCachePublicationStore,
  intent: AxHoverCachePublication,
  clientFor: (template: AxHoverCacheSource) => PublicationClient,
  confirmQuiescence: (intent: AxHoverCachePublication) => Promise<string | undefined>,
): Promise<boolean> {
  if (intent.state !== "dispatched") return false;
  const evidenceId = await confirmQuiescence(intent);
  if (!evidenceId) return false;
  const occupiedUid = await checkedClient(intent, clientFor(intent.template)).inspectTagName(intent.request.tagName);
  if (occupiedUid) return false;
  return store.abandonPublication(intent, { kind: "quiesced", evidenceId });
}
