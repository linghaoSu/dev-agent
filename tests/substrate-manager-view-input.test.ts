import { describe, expect, it } from "vitest";
// @ts-expect-error The manager image uses plain ESM.
import { validViewRound } from "../docker/substrate-review/actor-io.mjs";

describe("native Manager review view paths", () => {
  const round = { viewId: "view1", attempt: "group-1" };
  it("allows the bounded manifests the generator uses", () => {
    expect(validViewRound({ ...round, files: { "groups/g1/context.json": "{}", "diff-manifest.json": "{}" } })).toBe(true);
  });

  it.each(["../answer/final.txt", "groups/../context.json", "groups/g1/plan-manifest.json", "/context.json", "compare.json"])(
    "rejects any path outside the manifest set: %s", path => {
      expect(validViewRound({ ...round, files: { [path]: "{}" } })).toBe(false);
    },
  );

  it("enforces the aggregate UTF-8 byte limit", () => {
    expect(validViewRound({ ...round, files: { "context.json": "测".repeat(300 * 1024) } })).toBe(false);
  });
});
