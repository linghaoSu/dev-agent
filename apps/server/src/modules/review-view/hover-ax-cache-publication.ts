import type { CacheGenerationPublication } from "@ci-agent/runner/src/ax/substrate-cache.ts";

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

export type PublicationAbandonment = { kind: "occupied"; tagUid: string } | { kind: "quiesced"; evidenceId: string };

export interface AxHoverCachePublicationStore {
  /** Reads the original intent within the catalog scope. Any send still requires claimPublication. */
  findPublicationByOwner(owner: string): Promise<AxHoverCachePublication | undefined>;
  reservePublication(key: AxHoverCacheKey, owner: string, input: AxHoverCachePublicationInput): Promise<AxHoverCachePublication | undefined>;
  claimPublication(intent: AxHoverCachePublication): Promise<boolean>;
  publishConfirmed(intent: AxHoverCachePublication, tag: AxHoverCacheSource): Promise<AxHoverCachePublication | undefined>;
  abandonPublication(intent: AxHoverCachePublication, proof: PublicationAbandonment): Promise<boolean>;
}
