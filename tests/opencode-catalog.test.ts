import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  parseOpencodeModelsVerbose,
  readOpencodeCatalog,
  writeOpencodeCatalog,
} from "../apps/server/src/opencode-catalog.ts";
import { buildModelCatalogCommand } from "../packages/runner/src/index.ts";

const SAMPLE = [
  "[2mfetching providers…[0m",
  "github-copilot/claude-fable-5.1",
  "{",
  '  "id": "claude-fable-5.1",',
  '  "providerID": "github-copilot",',
  '  "name": "Claude Fable 5.1",',
  '  "family": "claude",',
  '  "status": "stable",',
  '  "limit": { "context": 200000, "input": 200000, "output": 64000 },',
  '  "capabilities": { "reasoning": true },',
  '  "cost": {},',
  '  "variants": { "low": {}, "medium": {}, "high": {} },',
  '  "release_date": "2026-02-01"',
  "}",
  "opencode/big-pickle",
  "{",
  '  "id": "big-pickle",',
  '  "providerID": "opencode",',
  '  "name": "Big Pickle",',
  '  "capabilities": { "reasoning": false },',
  '  "limit": { "context": 128000 },',
  '  "variants": {}',
  "}",
  "github-copilot/gpt-4.1",
  "",
].join("\n");

describe("opencode model catalog", () => {
  it("builds the catalog command only for opencode", () => {
    expect(buildModelCatalogCommand("opencode")).toEqual(["opencode", "models", "--verbose"]);
    expect(buildModelCatalogCommand("opencode", "/usr/local/bin/opencode"))
      .toEqual(["/usr/local/bin/opencode", "models", "--verbose"]);
    expect(buildModelCatalogCommand("codex")).toBeUndefined();
    expect(buildModelCatalogCommand("claude")).toBeUndefined();
  });

  it("parses verbose output including variants, empty variants and missing metadata", () => {
    expect(parseOpencodeModelsVerbose(SAMPLE)).toEqual([
      {
        id: "github-copilot/claude-fable-5.1",
        provider: "github-copilot",
        name: "Claude Fable 5.1",
        reasoning: true,
        contextTokens: 200000,
        variants: ["low", "medium", "high"],
      },
      {
        id: "opencode/big-pickle",
        provider: "opencode",
        name: "Big Pickle",
        reasoning: false,
        contextTokens: 128000,
        variants: [],
      },
      { id: "github-copilot/gpt-4.1", provider: "github-copilot", variants: [] },
    ]);
  });

  it("degrades to id-only entries when the metadata block is unparsable", () => {
    const parsed = parseOpencodeModelsVerbose("github-copilot/x\n{\n  not json,\n}\n");
    expect(parsed).toEqual([{ id: "github-copilot/x", provider: "github-copilot", variants: [] }]);
  });

  it("ignores banner text that is not a provider/model line", () => {
    expect(parseOpencodeModelsVerbose("no models found\nhttps://opencode.ai/docs\n")).toEqual([]);
  });

  it("round-trips the catalog through the provider dir", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opencode-catalog-"));
    const catalog = {
      fetchedAt: "2026-09-09T00:00:00.000Z",
      models: parseOpencodeModelsVerbose(SAMPLE),
    };
    await writeOpencodeCatalog(dir, catalog);
    expect(JSON.parse(await readFile(path.join(dir, "opencode-models.json"), "utf8"))).toEqual(catalog);
    await expect(readOpencodeCatalog(dir)).resolves.toEqual(catalog);
  });

  it("returns undefined when the catalog is absent, corrupt or the dir unset", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opencode-catalog-"));
    await expect(readOpencodeCatalog(dir)).resolves.toBeUndefined();
    await expect(readOpencodeCatalog(undefined)).resolves.toBeUndefined();
    await writeOpencodeCatalog(dir, { fetchedAt: "x", models: [] });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(dir, "opencode-models.json"), "{ not json");
    await expect(readOpencodeCatalog(dir)).resolves.toBeUndefined();
  });
});
