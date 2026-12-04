import { describe, expect, it } from "vitest";

import type { EnqueueWebhookInboxInput, TaskStore } from "../../apps/server/src/store.ts";

/**
 * Webhook inbox persistence (docs/operations/webhook-inbox.md), run against
 * every TaskStore implementation from `defineTaskStoreContract`.
 */
export function defineWebhookInboxStoreContract(
  withStore: (run: (store: TaskStore) => Promise<void>) => Promise<void>,
): void {
  describe("webhook inbox", () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 6, 6, 30, seconds)).toISOString();
    const input = (patch: Partial<EnqueueWebhookInboxInput> = {}): EnqueueWebhookInboxInput => ({
      eventKind: "merge_request",
      projectId: 1001,
      mergeRequestIid: 166,
      payload: { object_kind: "merge_request", object_attributes: { iid: 166 } },
      lastError: "P2034: Transaction failed due to a write conflict or a deadlock",
      nextAttemptAt: at(10),
      ...patch,
    });

    it("parks an event and round-trips its payload and subject", async () => {
      await withStore(async (store) => {
        const entry = await store.enqueueWebhookInboxEntry(input());
        expect(entry).toMatchObject({
          status: "PENDING",
          eventKind: "merge_request",
          projectId: 1001,
          mergeRequestIid: 166,
          payload: { object_kind: "merge_request", object_attributes: { iid: 166 } },
          attempts: 0,
          nextAttemptAt: at(10),
          lastError: "P2034: Transaction failed due to a write conflict or a deadlock",
        });
        expect(entry.issueIid).toBeUndefined();
        expect(await store.listWebhookInboxEntries()).toEqual([entry]);
      });
    });

    it("claims only due entries, oldest due first", async () => {
      await withStore(async (store) => {
        const later = await store.enqueueWebhookInboxEntry(input({ mergeRequestIid: 165, nextAttemptAt: at(20) }));
        const sooner = await store.enqueueWebhookInboxEntry(input({ mergeRequestIid: 164, nextAttemptAt: at(15) }));
        await store.enqueueWebhookInboxEntry(input({ mergeRequestIid: 163, nextAttemptAt: at(40) }));

        const claimed = await store.claimDueWebhookInboxEntries({ now: at(30), claimUntil: at(90), limit: 10 });
        expect(claimed.map((entry) => entry.id)).toEqual([sooner.id, later.id]);
        expect(claimed.every((entry) => entry.status === "REPLAYING" && entry.claimUntil === at(90))).toBe(true);

        // Leased rows are not due again until the lease runs out.
        expect(await store.claimDueWebhookInboxEntries({ now: at(35), claimUntil: at(120), limit: 10 })).toEqual([]);
      });
    });

    it("leases each due entry to exactly one of two concurrent claimers", async () => {
      await withStore(async (store) => {
        const entries = await Promise.all([163, 164, 165].map((iid) =>
          store.enqueueWebhookInboxEntry(input({ mergeRequestIid: iid, nextAttemptAt: at(0) }))));

        const [first, second] = await Promise.all([
          store.claimDueWebhookInboxEntries({ now: at(1), claimUntil: at(90), limit: 10 }),
          store.claimDueWebhookInboxEntries({ now: at(1), claimUntil: at(90), limit: 10 }),
        ]);
        const claimedIds = [...first, ...second].map((entry) => entry.id).sort();
        expect(claimedIds).toEqual(entries.map((entry) => entry.id).sort());
      });
    });

    it("hands an expired lease to the next claimer", async () => {
      await withStore(async (store) => {
        const entry = await store.enqueueWebhookInboxEntry(input({ nextAttemptAt: at(0) }));
        await store.claimDueWebhookInboxEntries({ now: at(1), claimUntil: at(5), limit: 1 });

        const reclaimed = await store.claimDueWebhookInboxEntries({ now: at(6), claimUntil: at(50), limit: 1 });
        expect(reclaimed.map((row) => [row.id, row.claimUntil])).toEqual([[entry.id, at(50)]]);
      });
    });

    it("settles a leased entry back to PENDING or to a final status, and only a leased one", async () => {
      await withStore(async (store) => {
        const entry = await store.enqueueWebhookInboxEntry(input({ nextAttemptAt: at(0) }));
        // Not leased yet: settling is refused, the row stays as it was.
        expect(await store.settleWebhookInboxEntry({ id: entry.id, status: "SUCCEEDED", attempts: 1 })).toBeUndefined();

        await store.claimDueWebhookInboxEntries({ now: at(1), claimUntil: at(30), limit: 1 });
        const retried = await store.settleWebhookInboxEntry({
          id: entry.id,
          status: "PENDING",
          attempts: 1,
          nextAttemptAt: at(45),
          lastError: "40001: could not serialize access",
        });
        expect(retried).toMatchObject({ status: "PENDING", attempts: 1, nextAttemptAt: at(45), lastError: "40001: could not serialize access" });
        expect(retried?.claimUntil).toBeUndefined();
        expect(await store.claimDueWebhookInboxEntries({ now: at(40), claimUntil: at(99), limit: 1 })).toEqual([]);

        await store.claimDueWebhookInboxEntries({ now: at(46), claimUntil: at(99), limit: 1 });
        const done = await store.settleWebhookInboxEntry({ id: entry.id, status: "SUCCEEDED", attempts: 2, completedAt: at(47) });
        expect(done).toMatchObject({ status: "SUCCEEDED", attempts: 2, completedAt: at(47) });
        expect(await store.claimDueWebhookInboxEntries({ now: at(59), claimUntil: at(99), limit: 1 })).toEqual([]);
        expect(await store.listWebhookInboxEntries({ statuses: ["SUCCEEDED"] })).toHaveLength(1);
        expect(await store.listWebhookInboxEntries({ statuses: ["PENDING", "FAILED"] })).toEqual([]);
      });
    });

    it("prunes only settled entries completed before the cutoff", async () => {
      await withStore(async (store) => {
        const old = await store.enqueueWebhookInboxEntry(input({ nextAttemptAt: at(0) }));
        const recent = await store.enqueueWebhookInboxEntry(input({ nextAttemptAt: at(0) }));
        const pending = await store.enqueueWebhookInboxEntry(input({ nextAttemptAt: at(50) }));
        await store.claimDueWebhookInboxEntries({ now: at(1), claimUntil: at(30), limit: 10 });
        await store.settleWebhookInboxEntry({ id: old.id, status: "FAILED", attempts: 8, completedAt: at(2) });
        await store.settleWebhookInboxEntry({ id: recent.id, status: "SUCCEEDED", attempts: 1, completedAt: at(20) });

        expect(await store.pruneWebhookInboxEntries(at(10))).toBe(1);
        expect((await store.listWebhookInboxEntries()).map((entry) => entry.id).sort()).toEqual([recent.id, pending.id].sort());
      });
    });
  });
}
