import { readFile } from "node:fs/promises";
import path from "node:path";

import { serializeFileWrites, writeJsonFileAtomic } from "./file-write-queue.ts";

/**
 * The model catalog `opencode models --verbose` prints, cached per deployment.
 *
 * opencode ids are `provider/model` and neither half is guessable: the console
 * used to let operators type a bare `claude-fable-5.1`, which opencode rejects
 * with an opaque `UnknownError`. Caching the catalog turns that into an
 * autocomplete. It is per-deployment state (which providers are logged in
 * decides the list) but not secret, so it lives beside the other provider
 * files rather than in the credential store.
 */

const CATALOG_FILE = "opencode-models.json";

export interface OpencodeCatalogModel {
  /** Full `provider/model` id, exactly what `--model` wants. */
  id: string;
  provider: string;
  name?: string;
  reasoning?: boolean;
  contextTokens?: number;
  /** Names accepted by `--variant`; empty when the model has no tiers. */
  variants: string[];
}

export interface OpencodeCatalog {
  fetchedAt: string;
  models: OpencodeCatalogModel[];
}

const ANSI_PATTERN = /\[[0-9;]*[A-Za-z]/g;
const ID_PATTERN = /^[A-Za-z0-9_.-]+\/[^\s]+$/;
/** Bounds on what a (possibly misbehaving) executable can put in our state file. */
const MAX_MODELS = 500;
const MAX_ID_LENGTH = 200;

function stripAnsi(line: string): string {
  return line.replace(ANSI_PATTERN, "");
}

/**
 * Parses `opencode models --verbose`: an id line followed by an optional
 * pretty-printed JSON block. The block is taken by brace balance rather than
 * by indentation because the CLI's formatting is not part of its contract; a
 * block that fails to parse degrades to an id-only entry, since the id alone
 * is already enough to launch with.
 */
export function parseOpencodeModelsVerbose(text: string): OpencodeCatalogModel[] {
  const lines = text.split(/\r?\n/).map(stripAnsi);
  const models: OpencodeCatalogModel[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const id = lines[index]!.trim();
    if (!ID_PATTERN.test(id) || id.length > MAX_ID_LENGTH) continue;
    const block = readJsonBlock(lines, index + 1);
    if (block) index = block.endLine;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, provider: id.slice(0, id.indexOf("/")), ...metadataFrom(block?.text) });
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

function readJsonBlock(lines: string[], start: number): { text: string; endLine: number } | undefined {
  // Only a block that opens on the line right after the id belongs to it;
  // anything else is the next entry (or noise) and must not be consumed.
  if (start >= lines.length || lines[start]!.trim() !== "{") return undefined;
  let depth = 0;
  const collected: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    collected.push(line);
    for (const char of line) {
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
    }
    if (depth <= 0) return { text: collected.join("\n"), endLine: index };
  }
  return undefined;
}

function metadataFrom(text: string | undefined): Omit<OpencodeCatalogModel, "id" | "provider"> {
  if (!text) return { variants: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { variants: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { variants: [] };
  const record = parsed as Record<string, unknown>;
  const limit = record.limit as Record<string, unknown> | undefined;
  const capabilities = record.capabilities as Record<string, unknown> | undefined;
  const variants = record.variants;
  const context = limit && typeof limit === "object" ? limit.context : undefined;
  return {
    ...(typeof record.name === "string" && record.name ? { name: record.name.slice(0, MAX_ID_LENGTH) } : {}),
    ...(capabilities && typeof capabilities === "object" && typeof capabilities.reasoning === "boolean"
      ? { reasoning: capabilities.reasoning }
      : {}),
    ...(typeof context === "number" && Number.isFinite(context) ? { contextTokens: context } : {}),
    variants: variants && typeof variants === "object" && !Array.isArray(variants)
      ? Object.keys(variants as Record<string, unknown>)
      : [],
  };
}

/** Undefined when the catalog was never fetched or is unreadable/corrupt. */
export async function readOpencodeCatalog(providerAuthDir?: string): Promise<OpencodeCatalog | undefined> {
  if (!providerAuthDir) return undefined;
  let raw: string;
  try {
    raw = await readFile(path.join(providerAuthDir, CATALOG_FILE), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt cache is a hint, not state anything depends on: dropping it
    // shows "尚未获取目录" instead of failing the whole overview request.
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.fetchedAt !== "string" || !Array.isArray(record.models)) return undefined;
  const models = record.models.flatMap((entry): OpencodeCatalogModel[] => {
    if (!entry || typeof entry !== "object") return [];
    const model = entry as Record<string, unknown>;
    if (typeof model.id !== "string" || !model.id) return [];
    return [{
      id: model.id,
      provider: typeof model.provider === "string" ? model.provider : model.id.split("/")[0]!,
      ...(typeof model.name === "string" ? { name: model.name } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(typeof model.contextTokens === "number" ? { contextTokens: model.contextTokens } : {}),
      variants: Array.isArray(model.variants) ? model.variants.filter((v): v is string => typeof v === "string") : [],
    }];
  });
  return { fetchedAt: record.fetchedAt, models };
}

export async function writeOpencodeCatalog(providerAuthDir: string, catalog: OpencodeCatalog): Promise<void> {
  const file = path.join(providerAuthDir, CATALOG_FILE);
  await serializeFileWrites(file, () => writeJsonFileAtomic(file, `${JSON.stringify(catalog, null, 2)}\n`));
}
