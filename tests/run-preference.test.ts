import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getModelSelection } from "../apps/server/src/model-selection.ts";
import {
  isMirrorDegraded,
  mirrorSystemPreference,
  resetMirrorDegradedForTests,
  resolveModelSelection,
  resolveSystemDefaultAgent,
  type SystemPreferenceSource,
} from "../apps/server/src/run-preference.ts";
import { InMemoryStore, type TaskStore } from "../apps/server/src/store.ts";

let providerAuthDir: string;

class RecordingLogger {
  entries: Array<{ obj: object; msg: string }> = [];
  warn(obj: object, msg: string): void {
    this.entries.push({ obj, msg });
  }
  messages(): string[] {
    return this.entries.map((entry) => entry.msg);
  }
}

beforeEach(async () => {
  resetMirrorDegradedForTests();
  providerAuthDir = await mkdtemp(path.join(tmpdir(), "run-preference-"));
});

afterEach(async () => {
  resetMirrorDegradedForTests();
  await rm(providerAuthDir, { recursive: true, force: true });
});

async function writeModelsFile(value: unknown): Promise<void> {
  await writeFile(path.join(providerAuthDir, "models.json"), `${JSON.stringify(value)}\n`);
}

async function storeWithSystemRow(
  patch: Parameters<TaskStore["upsertRunPreference"]>[1],
): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  await store.upsertRunPreference({ scopeKind: "system" }, patch);
  return store;
}

function source(overrides: Partial<SystemPreferenceSource> = {}): SystemPreferenceSource {
  return { ...overrides };
}

describe("resolveModelSelection", () => {
  it("merges the row over the file field by field under enforce", async () => {
    await writeModelsFile({ claude: { model: "sonnet" }, codex: { effort: "low", model: "gpt-4" } });
    const store = await storeWithSystemRow({
      perAgent: { codex: { model: "gpt-5" }, opencode: { model: "kimi" } },
    });

    expect(await resolveModelSelection(source({ store }), { providerAuthDir })).toEqual({
      claude: { model: "sonnet" },
      // Row wins on model, the file's effort survives: the migration writes
      // the row once, so later file edits must not be swallowed wholesale.
      codex: { effort: "low", model: "gpt-5" },
      opencode: { model: "kimi" },
    });
  });

  it("falls back to the file when there is no store or the row read fails", async () => {
    await writeModelsFile({ codex: { model: "gpt-4" } });
    const expected = await getModelSelection({ providerAuthDir });
    const logger = new RecordingLogger();
    const failing = {
      getRunPreference: async () => {
        throw new Error("db is down");
      },
    } as unknown as Pick<TaskStore, "getRunPreference">;

    expect(await resolveModelSelection(source(), { providerAuthDir })).toEqual(expected);
    expect(await resolveModelSelection(source({ store: failing, logger }), { providerAuthDir })).toEqual(expected);
    expect(logger.messages()).toEqual([expect.stringContaining("读取 system 运行偏好行失败")]);
  });

  it("keeps a corrupt models.json fatal instead of silently launching on the CLI default", async () => {
    await writeFile(path.join(providerAuthDir, "models.json"), "{ not json");
    const store = await storeWithSystemRow({ perAgent: { codex: { model: "gpt-5" } } });

    // The file is still the operator's only channel on a legacy deployment;
    // swallowing the parse error would run a whole task on a model nobody
    // chose, with nothing but a warn to show for it.
    await expect(resolveModelSelection(source({ store }), { providerAuthDir }))
      .rejects.toMatchObject({ statusCode: 503 });
  });

});

describe("resolveSystemDefaultAgent", () => {
  it("adopts the row only when it differs from the deployment baseline", async () => {
    const store = await storeWithSystemRow({ defaultAgent: "claude" });
    expect(await resolveSystemDefaultAgent(source({ store }), "codex", "codex"))
      .toEqual({ agent: "claude", adopt: true });

    // The migration snapshots the effective default, which on an untouched
    // deployment IS the DEFAULT_AGENT value; adopting it would pin that
    // environment channel shut forever.
    const baseline = await storeWithSystemRow({ defaultAgent: "codex" });
    expect(await resolveSystemDefaultAgent(source({ store: baseline }), "codex", "codex"))
      .toEqual({ agent: "codex", adopt: false });
  });

  it("does not adopt without a row or a store", async () => {
    const empty = new InMemoryStore();
    expect(await resolveSystemDefaultAgent(source({ store: empty }), "codex", "codex"))
      .toEqual({ agent: "codex", adopt: false });
    expect(await resolveSystemDefaultAgent(source(), "codex", "codex")).toEqual({ agent: "codex", adopt: false });
  });
});

describe("mirrorSystemPreference", () => {
  it("writes the row and reports success", async () => {
    const store = new InMemoryStore();
    expect(await mirrorSystemPreference({ store }, { defaultAgent: "claude" })).toBe(true);
    expect((await store.getRunPreference({ scopeKind: "system" }))?.defaultAgent).toBe("claude");
    expect(isMirrorDegraded()).toBe(false);
  });

  it("degrades this process to file-first when the row write fails", async () => {
    await writeModelsFile({ codex: { model: "gpt-4" } });
    const store = await storeWithSystemRow({ perAgent: { codex: { model: "gpt-5" } } });
    const logger = new RecordingLogger();
    const failing = {
      getRunPreference: store.getRunPreference.bind(store),
      upsertRunPreference: async () => {
        throw new Error("db is down");
      },
    } as unknown as Pick<TaskStore, "getRunPreference" | "upsertRunPreference">;

    expect(await mirrorSystemPreference({ store: failing, logger }, { defaultAgent: "claude" }))
      .toBe(false);
    expect(isMirrorDegraded()).toBe(true);
    // The row still holds the value the console just replaced, so preferring
    // it would inject a value the operator already changed.
    expect(await resolveModelSelection({ store }, { providerAuthDir }))
      .toEqual({ codex: { model: "gpt-4" } });
  });

  it("reports false without a store and does not degrade the process", async () => {
    expect(await mirrorSystemPreference({}, { defaultAgent: "claude" })).toBe(false);
    expect(isMirrorDegraded()).toBe(false);
  });
});
