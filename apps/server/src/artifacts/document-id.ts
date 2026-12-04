import { ArtifactError } from "./types.ts";

const BARE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extract a canonical Sketch documentId from a share URL or bare UUID.
 * Ignores query, fragment, /v/, /f/, layerPath.
 */
export function extractSketchDocumentId(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) {
    return undefined;
  }
  if (BARE_UUID_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    if (host !== "sketch.com" && host !== "www.sketch.com") {
      return undefined;
    }
    const match = url.pathname.match(
      /^\/s\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i,
    );
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Normalize an alias entry (share URL or bare UUID) to documentId. */
export function canonicalizeAlias(alias: string): string {
  const id = extractSketchDocumentId(alias);
  if (!id) {
    throw new ArtifactError(
      "invalid-request",
      `alias is not a valid Sketch share URL or documentId: ${alias.slice(0, 80)}`,
    );
  }
  return id;
}
