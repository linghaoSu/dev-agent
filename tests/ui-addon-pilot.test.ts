import { describe, expect, it } from "vitest";
import { readAddonPreview } from "../apps/web/src/views/settings/addon-preview.ts";

const digest = (digit: string) => "sha256:" + digit.repeat(64);
const stable = { docker: digest("1"), substrate: digest("2") };
const candidate = { docker: digest("3"), substrate: digest("4") };
const pins = [{ backend: "docker", digest: stable.docker, count: 1 }, { backend: "substrate", digest: candidate.substrate, count: 1 }];
const impact = { waiting: 0, protected: 3, projectBindings: 0, pins };
const pilot = { projectId: 17, commit: "a".repeat(40), candidate, current: "withdrawn", impact };
const preview = {
  schema: "dev-agent/addon-preview/v1", id: "addon-ink", login: ["interactive", "json", "apikey"],
  explicitService: true, operations: ["review"], stable, pilot,
};
const read = (data: unknown) => readAddonPreview(new Blob([JSON.stringify(data)]));

describe("local addon checker exports", () => {
  it("accepts explicit AGY login methods without importing JSON", async () => {
    for (const login of [["apikey"], ["interactive"], ["apikey", "interactive"]]) {
      const value = { ...preview, id: "addon-agy", login };
      expect(await read(value)).toEqual({ value });
    }
  });

  it("keeps measured zeros, partial pin coverage, offline and declaration-only states distinct", async () => {
    for (const value of [preview, { ...preview, pilot: { ...pilot, impact: null } },
      { ...preview, explicitService: false, stable: { ...stable, substrate: null }, pilot: null }]) {
      expect(await read(value)).toEqual({ value });
    }
  });

  it("locates missing fields and rejects malformed or inconsistent declarations and impact", async () => {
    expect(await read({ ...preview, login: undefined })).toEqual({ field: "login" });
    expect(await read({ ...preview, pilot: { ...pilot, impact: undefined } })).toEqual({ field: "pilot.impact" });
    expect(await read({ ...preview, stable: { ...stable, docker: "invalid" } })).toEqual({ field: "stable.docker" });
    for (const patch of [
      { schema: "unsupported" }, { login: ["apikey", "apikey"] }, { login: [] }, { id: "addon-agy" },
      { explicitService: false }, { operations: ["implementation"] }, { pilot: { ...pilot, projectId: 0 } },
      { pilot: { ...pilot, candidate: { ...candidate, substrate: null } } },
    ]) expect(await read({ ...preview, ...patch })).toHaveProperty("field");
    for (const patch of [
      { projectBindings: -1 }, { waiting: null }, { protected: 1 }, { pins: [pins[0], pins[0]] },
      { pins: [{ ...pins[0], digest: candidate.substrate }] },
    ]) {
      expect(await read({ ...preview, pilot: { ...pilot, impact: { ...impact, ...patch } } })).toEqual({ field: "pilot.impact" });
    }
  });

  it("rejects registry, secret and unknown data without reflecting values, keys or read errors", async () => {
    for (const data of [[{ id: "addon-ink", image: "private", login: ["apikey"] }],
      { ...preview, "private": "value" }, { ...preview, pilot: { ...pilot, approval: "private" } },
      { ...preview, stable: { ...stable, docker: "private@" + stable.docker } },
      { ...preview, pilot: { ...pilot, impact: { ...impact, pins: [{ ...pins[0], token: "private" }] } } }]) {
      const result = await read(data);
      expect(result).toHaveProperty("field");
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(await readAddonPreview({ size: 20, text: async () => { throw new Error("private"); } })).toEqual({ field: "file" });
    expect(await readAddonPreview(new Blob(["{bad JSON"]))).toEqual({ field: "file" });
    expect(await readAddonPreview({ size: 16_385, text: async () => JSON.stringify(preview) })).toEqual({ field: "file" });
  });
});
