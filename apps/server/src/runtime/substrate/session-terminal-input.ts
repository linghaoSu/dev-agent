import type { InteractiveProcessHandle } from "@ci-agent/runner";

/** One writer serves every terminal attachment for this owned Substrate Session. */
export function createSubstrateSessionInput(input: {
  queueLimitBytes: number;
  acceptInput(): Promise<number | undefined>;
  deliver(data: string | Buffer, inputRevision: number): Promise<void>;
}): NonNullable<InteractiveProcessHandle["writeUserInput"]> {
  if (!Number.isSafeInteger(input.queueLimitBytes) || input.queueLimitBytes <= 0) throw new Error("Invalid terminal input queue limit");
  let queuedBytes = 0;
  let queue: Promise<void> = Promise.resolve();
  let failed = false;
  return async data => {
    const bytes = Buffer.byteLength(data);
    if (!bytes) return;
    if (failed || queuedBytes + bytes > input.queueLimitBytes) throw new Error("Session input is closed or unconfirmed");
    const accepted = typeof data === "string" ? data : Buffer.from(data);
    queuedBytes += bytes;
    const next = queue.then(async () => {
      if (failed) throw new Error("Session input is closed or unconfirmed");
      const revision = await input.acceptInput();
      if (revision === undefined) throw new Error("Session input is closed or unconfirmed");
      await input.deliver(accepted, revision);
    });
    queue = next.catch(() => { failed = true; });
    try { await next; }
    finally { queuedBytes -= bytes; }
  };
}
