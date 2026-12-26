/**
 * Project profile records as the store speaks them (docs/design/project-profile-design.md): the store's input,
 * patch and guard types, the dedupe fingerprint and the content comparison the store uses to bump a rule's version.
 * Moved here from apps/server/src/project-profile.ts (consolidation-plan-2026-11 1.4): the kernel's storage layer
 * holds the profile tables, so it no longer imports the module side; body validation stays in project-profile.ts.
 */
import { createHash } from "node:crypto";

import type {
  FindingOutcomeRecord,
  ProfileBackfillRecord,
  ProfileBackfillStatus,
  ProfileEvidenceKind,
  ProfileHarvestStateRecord,
  ProfileRuleContent,
  ProfileRuleOrigin,
  ProfileRuleStatus,
  ProfileSettings,
} from "@ci-agent/shared";

export interface ProfileActor {
  userId?: number;
  username?: string;
}

export interface ProfileRuleEvidenceInput {
  kind: ProfileEvidenceKind;
  sourceKey: string;
  mergeRequestIid?: number;
  url?: string;
  quote?: string;
  authorUsername?: string;
  observedAt: string;
  /** The harvest task that collected it; stored, not shown. */
  harvestTaskId?: string;
  /** Written by a history backfill batch (§2.2.12). */
  backfill?: boolean;
}

export interface ProfileRuleCreateInput extends ProfileRuleContent {
  status: ProfileRuleStatus;
  origin: ProfileRuleOrigin;
  createdBy?: ProfileActor;
  /** Set when the rule is created active: its creator confirmed it. */
  confirmedBy?: ProfileActor;
  evidence?: ProfileRuleEvidenceInput[];
}

/** A missing key leaves the field alone. `content` replaces every content field and bumps `version`. */
export interface ProfileRuleUpdate {
  content?: ProfileRuleContent;
  status?: ProfileRuleStatus;
  statusNote?: string | null;
  confirmedBy?: ProfileActor;
  mergedIntoSeq?: number | null;
  /** `threshold` policy's due time; null clears it. */
  promotionDueAt?: string | null;
}

/** Per-rule outcome counters recomputed by a harvest (§2.2.6, §2.2.9). Unknown seqs are ignored. */
export interface ProfileRuleStatsEntry {
  seq: number;
  acceptCount: number;
  rejectCount: number;
  /** null = fresh. */
  staleSince: string | null;
}

/** What `recordFindingOutcomes` writes; `id` / `createdAt` are assigned by the store. */
export type FindingOutcomeInput = Omit<FindingOutcomeRecord, "id" | "createdAt">;

/** Numeric task payload marker used by existing Profile Harvest tasks. */
export const PROFILE_HARVEST_TOKENS_SETTLED_KEY = "profileHarvestTokensSettled";

/** `updateProfileHarvestState`: a missing key leaves the field alone; null clears a nullable one. */
export type ProfileHarvestStatePatch = {
  [K in Exclude<keyof ProfileHarvestStateRecord, "projectId" | "createdAt" | "updatedAt">]?:
    undefined extends ProfileHarvestStateRecord[K] ? ProfileHarvestStateRecord[K] | null : ProfileHarvestStateRecord[K];
};

/** §2.2.12: what starting a backfill writes. */
export type ProfileBackfillCreateInput = Pick<
  ProfileBackfillRecord,
  "projectId" | "rangeFrom" | "rangeTo" | "mergeRequests" | "tokenBudget" | "startedByUserId" | "startedByUsername" | "currentTaskId" | "nextBatchAt"
>;

type ProfileBackfillPatchable = Omit<ProfileBackfillRecord, "projectId" | "rangeTo" | "startedAt" | "updatedAt">;

/** A missing key leaves the field alone, `null` clears an optional one; `add` increments counters atomically. */
export type ProfileBackfillPatch = {
  [K in keyof ProfileBackfillPatchable]?: undefined extends ProfileBackfillPatchable[K] ? ProfileBackfillPatchable[K] | null : ProfileBackfillPatchable[K];
} & {
  add?: Partial<Record<"tokensUsed" | "outcomesWritten" | "candidatesCreated" | "evidenceAdded" | "batches" | "tokenBudget", number>>;
};

/** The backfill update applies only while it is in one of these statuses / on this batch task (`null` = none). */
export interface ProfileBackfillGuard {
  statuses?: readonly ProfileBackfillStatus[];
  currentTaskId?: string | null;
  /** Another extension may already have finished with the same budget and boundary. */
  total?: number;
  /** Compare-and-set on the budget, so two top-ups cannot both pass the cap check. */
  tokenBudget?: number;
}

/** The update applies only while the rule is still at this version / in one of these statuses. */
export interface ProfileRuleGuard {
  version?: number;
  statuses?: readonly ProfileRuleStatus[];
}

export type ProfileRuleUpdateResult<R> =
  | { ok: true; rule: R }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; rule: R };

export interface ProfileRuleUsage {
  injectedSeqs?: readonly number[];
  citedSeqs?: readonly number[];
  at: string;
}

/** `null` clears an optional setting (back to "follow the review's credential" / the default model). */
export type ProfileSettingsPatch = Partial<Omit<ProfileSettings, "updatedAt" | "embeddingCredentialId" | "embeddingModel">> & {
  embeddingCredentialId?: string | null;
  embeddingModel?: string | null;
};

/**
 * §2.2.5: category + sorted globs + the title lowercased without punctuation
 * or spaces. Phase 2 merges candidates that share it; phase 1 only stores it.
 */
export function profileRuleFingerprint(content: Pick<ProfileRuleContent, "category" | "pathGlobs" | "title">): string {
  const title = content.title.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
  return createHash("sha256")
    .update(JSON.stringify([content.category, [...content.pathGlobs].sort(), title]))
    .digest("hex");
}

/** Whether the rule's content (what reaches a prompt) differs; only then does an edit bump the version. */
export function profileContentChanged(a: ProfileRuleContent, b: ProfileRuleContent): boolean {
  const pick = (content: ProfileRuleContent) => JSON.stringify([
    content.title, content.body, content.why ?? "", content.category, content.strength,
    content.pathGlobs, content.languages, content.triggers, content.examples.bad ?? "", content.examples.good ?? "", content.pinned,
  ]);
  return pick(a) !== pick(b);
}
