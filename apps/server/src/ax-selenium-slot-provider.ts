import { randomUUID } from "node:crypto";
import type { AxBrowserSlot, PendingBrowserSession, postgresAxBrowserSessions } from "./ax-browser-session-binding.ts";
import type { AxSeleniumAllocator, AxSeleniumDisplayLease } from "./ax-selenium-broker.ts";

export interface AxSeleniumSlotProvision {
  readonly slotId: string;
  readonly slotEpoch: string;
  /** Construct a handle over already provisioned isolated resources.
   * This must not contact Grid, start a recorder, or publish a preview. */
  open(request: PendingBrowserSession, displayId: string): Omit<AxSeleniumDisplayLease, "displayId" | "slot">;
}

/** The first deployment supports a single actual slot. PostgreSQL arbitrates
 * its use, even between app instances and across provisioner epochs. */
export function createAxSeleniumSlotProvider(
  bindings: Pick<ReturnType<typeof postgresAxBrowserSessions>, "readSlot">,
  provision: AxSeleniumSlotProvision,
) {
  const { slotId, slotEpoch } = provision;
  const open = (request: PendingBrowserSession, displayId: string): AxSeleniumDisplayLease => {
    const slot: AxBrowserSlot = { slotId, slotEpoch, displayId };
    return { ...provision.open(request, displayId), slot, displayId };
  };

  return {
    async acquire(request) {
      return open(request, randomUUID());
    },
    async restore(request: PendingBrowserSession, displayId: string) {
      const state = await bindings.readSlot(request, displayId);
      if (!state || state.slotId !== slotId || state.slotEpoch !== slotEpoch) return undefined;
      return { ...state, lease: open(request, displayId) };
    },
  } satisfies AxSeleniumAllocator & { restore: (request: PendingBrowserSession, displayId: string) => Promise<unknown> };
}
