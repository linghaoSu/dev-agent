import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error The manager image uses plain ESM.
import { actorOrigin, request, readSmall, readSmallBytes, validViewRound } from "../docker/substrate-review/actor-io.mjs";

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

it("preserves hover handoff bytes while keeping text reads bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hover-io-"));
  try {
    const file = join(dir, "result.json");
    const raw = Buffer.from([0xff, 0x61]);
    await writeFile(file, raw);
    expect(await readSmallBytes(file, raw.length)).toEqual(raw);
    expect(await readSmall(file, raw.length)).toBe(raw.toString("utf8"));
    await expect(readSmallBytes(file, 1)).rejects.toThrow("Invalid actor handoff file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("uses the scoped tool origin and enforces its JSON byte budget", async () => {
  expect(actorOrigin("https://hover.example")).toBe("https://hover.example");
  expect(() => actorOrigin("https://hover.example/path")).toThrow("Invalid review origin");
  const signal = AbortSignal.timeout(5000);
  const input = "data:application/json,%7B%7D";
  expect(await request(input, { signal, maxJsonBytes: 2 })).toEqual({});
  await expect(request(input, { signal, maxJsonBytes: 1 })).rejects.toThrow("exceeds size limit");
});
