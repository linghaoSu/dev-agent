import { describe, expect, it, vi } from "vitest";
import { createSubstrateHoverCacheSweep } from "../apps/server/src/runtime/substrate/hover-cache-reaper.ts";
import { SubstrateControlError } from "../packages/runner/src/substrate/control.ts";

const metadata = { atespace: "ci", name: "cache-tag", uid: "11111111-1111-1111-1111-111111111111", version: "2" };
const tag = { metadata, scope: 1, sourceActor: { atespace: "ci", name: "prewarm" } };

function fixture() {
  const cache = { expired: vi.fn().mockResolvedValue(["cache-key"]),
    unpublished: vi.fn().mockResolvedValue(undefined), retireUnpublished: vi.fn(),
    beginRetirement: vi.fn().mockResolvedValue(metadata), confirmRetirement: vi.fn().mockResolvedValue(true) };
  const control = { getTag: vi.fn().mockResolvedValueOnce(tag).mockResolvedValue(undefined), deleteTag: vi.fn().mockResolvedValue(tag) };
  const onError = vi.fn();
  const sweep = createSubstrateHoverCacheSweep(cache, control, "ci", onError);
  return { cache, control, onError, reap: () => sweep(new AbortController().signal) };
}

describe("native dependency cache retention", () => {
  it("retires an abandoned publication only after confirming its Tag is absent", async () => {
    const { cache, control, reap } = fixture();
    cache.unpublished.mockResolvedValue({ atespace: "ci", name: metadata.name, sourceRunId: "producer" });
    await reap();
    expect(cache.retireUnpublished).not.toHaveBeenCalled();
    expect(control.deleteTag).not.toHaveBeenCalled();
    await reap();
    expect(cache.retireUnpublished).toHaveBeenCalledWith("cache-key", "producer", expect.any(Date));
    expect(cache.beginRetirement).not.toHaveBeenCalled();
  });
  it("keeps looking up a Tag only after the shared borrower fence admits retirement", async () => {
    const { cache, control, reap } = fixture();
    cache.beginRetirement.mockResolvedValue(undefined);
    await reap();
    expect(control.getTag).not.toHaveBeenCalled();
    expect(cache.confirmRetirement).not.toHaveBeenCalled();
  });

  it("rejects another UID or an unrelated version change", async () => {
    const { cache, control, reap, onError } = fixture();
    control.getTag.mockReset().mockResolvedValueOnce({ ...tag, metadata: { ...metadata, uid: "replacement" } })
      .mockResolvedValueOnce({ ...tag, metadata: { ...metadata, version: "3" } });
    await reap();
    await reap();
    expect(control.deleteTag).not.toHaveBeenCalled();
    expect(cache.confirmRetirement).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("rechecks absence before confirming a retried deletion", async () => {
    const { cache, control, reap } = fixture();
    const deleting = { ...metadata, version: "3", deleteTime: { seconds: "42", nanos: 0 } };
    control.getTag.mockReset().mockResolvedValueOnce({ ...tag, metadata: deleting }).mockResolvedValueOnce(undefined);
    control.deleteTag.mockRejectedValue(new SubstrateControlError("DeleteTag", 5));
    await reap();
    expect(control.deleteTag).toHaveBeenCalledWith(deleting, expect.any(AbortSignal));
    expect(cache.confirmRetirement).toHaveBeenCalledWith("cache-key", metadata.uid);
  });
});
