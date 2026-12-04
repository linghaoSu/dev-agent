import { expect, it, vi } from "vitest";

import { AxHoverCacheOwnerLeasedError, identifyAxHoverCache, leaseAxHoverCache, type AxHoverCacheCatalog } from "../apps/server/src/modules/review-view/hover-ax-cache.ts";

const input = {
  gitlabUrl: "https://gitlab.example/instance/", projectId: 1001, installRoot: "packages/app",
  lockfile: Buffer.from("lockfileVersion: 9.0\n"), pnpmVersion: "10.33.4",
  runnerImageDigest: `sha256:${"b".repeat(64)}`, runnerPlatform: "linux/amd64", registryPolicySha256: "c".repeat(64),
};
const cacheAtespace = "ci-agent-1001-cache";
const owner = "durable-hover-task";
const findByOwner = async () => undefined;
const source = { atespace: cacheAtespace, name: "cache-source", uid: "source-uid" };
const leaseSource = { atespace: source.atespace, name: source.name, tagUid: source.uid };

it("shares the key for the same lock and isolates exact repository, partition, policy and toolchain provenance", () => {
  const expected = identifyAxHoverCache(input);
  expect(expected?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(identifyAxHoverCache({ ...input, gitlabUrl: "https://GITLAB.example/instance", lockfile: Buffer.from(input.lockfile) }))
    .toEqual(expected);
  for (const variant of [
    { projectId: 3402 }, { gitlabUrl: "https://other.example/instance" }, { gitlabUrl: "https://gitlab.example/other" },
    { installRoot: "packages/other" }, { lockfile: Buffer.concat([input.lockfile, Buffer.from("\n")]) }, { pnpmVersion: "10.33.2" },
    { runnerImageDigest: `sha256:${"d".repeat(64)}` }, { runnerPlatform: "linux/arm64" }, { registryPolicySha256: "e".repeat(64) },
  ]) expect(identifyAxHoverCache({ ...input, ...variant })).not.toEqual(expected);
  expect(() => identifyAxHoverCache({ ...input, installRoot: "packages/../other" })).toThrow("Invalid AX hover cache");
  expect(() => identifyAxHoverCache({ ...input, gitlabUrl: "https://mock:mock@gitlab.example" })).toThrow("Invalid AX hover cache");
});

it("uses no cache source for a missing lock or catalog entry", async () => {
  const acquireReady = vi.fn<AxHoverCacheCatalog["acquireReady"]>().mockResolvedValue(undefined);
  await expect(leaseAxHoverCache({ acquireReady, findByOwner }, { ...input, lockfile: undefined }, cacheAtespace, owner)).resolves.toBeUndefined();
  expect(acquireReady).not.toHaveBeenCalled();
  await expect(leaseAxHoverCache({ acquireReady, findByOwner }, input, cacheAtespace, owner)).resolves.toBeUndefined();
  expect(acquireReady).toHaveBeenCalledWith(identifyAxHoverCache(input), owner, undefined);
});

it("hands the exact source to the caller without releasing its catalog lease", async () => {
  const lease = { key: identifyAxHoverCache(input)!, source: leaseSource, claimCloneDispatch: vi.fn(async () => source) };
  await expect(leaseAxHoverCache({ acquireReady: async () => lease, findByOwner }, input, cacheAtespace, owner)).resolves.toBe(lease);
  expect(lease.claimCloneDispatch).not.toHaveBeenCalled();
});

it.each([
  { key: { projectId: 3402, fingerprint: identifyAxHoverCache(input)!.fingerprint } },
  { key: { projectId: 1001, fingerprint: "f".repeat(64) } },
  { source: { ...leaseSource, atespace: "unrelated" } },
  { source: { ...leaseSource, tagUid: "" } },
])("preserves a mismatched reader for explicit reconciliation", async mismatch => {
  const lease = { key: identifyAxHoverCache(input)!, source: leaseSource, claimCloneDispatch: vi.fn(async () => source), ...mismatch };
  await expect(leaseAxHoverCache({ acquireReady: async () => lease, findByOwner }, input, cacheAtespace, owner))
    .rejects.toThrow("Registered AX hover cache lease does not match the requested cache");
  expect(lease.claimCloneDispatch).not.toHaveBeenCalled();
});

it("keeps a committed lease when the initiating caller cancels", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled fixture");
  const lease = { key: identifyAxHoverCache(input)!, source: leaseSource, claimCloneDispatch: vi.fn(async () => source) };
  const acquireReady = vi.fn(async () => { controller.abort(reason); return lease; });
  await expect(leaseAxHoverCache({ acquireReady, findByOwner }, input, cacheAtespace, owner, controller.signal)).rejects.toBe(reason);
  expect(lease.claimCloneDispatch).not.toHaveBeenCalled();
  expect(acquireReady).toHaveBeenCalledWith(lease.key, owner, controller.signal);
});

it("recovers a stored lease before looking for a new source", async () => {
  const key = identifyAxHoverCache(input)!;
  const lease = { key, source: leaseSource, claimCloneDispatch: vi.fn(async () => source) };
  const findByOwner = vi.fn(async () => lease);
  const acquireReady = vi.fn<AxHoverCacheCatalog["acquireReady"]>();
  await expect(leaseAxHoverCache({ acquireReady, findByOwner }, input, cacheAtespace, owner)).resolves.toBe(lease);
  expect(findByOwner).toHaveBeenCalledWith(key, owner);
  expect(acquireReady).not.toHaveBeenCalled();

  const controller = new AbortController();
  findByOwner.mockImplementationOnce(async () => {
    controller.abort(new Error("recovery canceled"));
    return lease;
  });
  await expect(leaseAxHoverCache({ acquireReady, findByOwner }, input, cacheAtespace, owner, controller.signal))
    .rejects.toThrow("recovery canceled");
  expect(lease.claimCloneDispatch).not.toHaveBeenCalled();
});

it("recovers if another attempt records this owner's lease first", async () => {
  const lease = { key: identifyAxHoverCache(input)!, source: leaseSource, claimCloneDispatch: vi.fn(async () => source) };
  const findByOwner = vi.fn<AxHoverCacheCatalog["findByOwner"]>().mockResolvedValueOnce(undefined).mockResolvedValueOnce(lease);
  const acquireReady = vi.fn<AxHoverCacheCatalog["acquireReady"]>().mockRejectedValue(new AxHoverCacheOwnerLeasedError());
  await expect(leaseAxHoverCache({ acquireReady, findByOwner }, input, cacheAtespace, owner)).resolves.toBe(lease);
  expect(findByOwner).toHaveBeenCalledTimes(2);
  expect(lease.claimCloneDispatch).not.toHaveBeenCalled();
});
