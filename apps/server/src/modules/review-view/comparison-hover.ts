import { comparisonHoverSources, type DiffFile, type DiffSnapshot, type ReviewViewHoverDef, type ReviewViewHoverFile } from "@ci-agent/shared";

/** §19.3.5 a comparison may share either side with the full view. */
export function comparisonHoverSlice(slice: ReviewViewHoverFile, file: Pick<DiffFile, "newSameAsHead" | "oldSameAsBase">): ReviewViewHoverFile | undefined {
  const newSide = file.newSameAsHead === true;
  const oldSide = file.oldSameAsBase === true;
  if (!newSide && !oldSide) return undefined;
  return {
    tokens: newSide ? slice.tokens : [],
    diagnostics: newSide ? slice.diagnostics : [],
    ...(newSide && slice.truncated ? { truncated: true } : {}),
    ...(slice.symbols ? { symbols: slice.symbols } : {}),
    ...(oldSide && slice.oldTokens ? { oldTokens: slice.oldTokens } : {}),
  };
}

/** The rendered tokens and all token-addressed reads must resolve the same
 * slice. A shared caller does not imply that its declaration is unchanged. */
export async function comparisonHoverFile(
  full: DiffSnapshot,
  diff: DiffSnapshot,
  file: DiffFile,
  read: (id: string) => Promise<ReviewViewHoverFile | null | undefined>,
): Promise<ReviewViewHoverFile | undefined> {
  const { newId, oldId } = comparisonHoverSources(full)(file);
  const head = newId ? await read(newId) : undefined;
  const base = oldId === newId ? head : oldId ? await read(oldId) : undefined;
  if (!head && !base) return undefined;
  const slice = comparisonHoverSlice({
    tokens: head?.tokens ?? [],
    diagnostics: head?.diagnostics ?? [],
    ...(head?.truncated && { truncated: true }),
    ...(base?.oldTokens && { oldTokens: base.oldTokens }),
    ...((head?.symbols || base?.symbols) && { symbols: { ...head?.symbols, ...base?.symbols } }),
  }, file);
  if (!slice) return undefined;
  const oldFiles = new Map<string, DiffFile>();
  const newFiles = new Map<string, DiffFile>();
  for (const candidate of diff.files) {
    if (candidate.oldPath && candidate.change !== "added") oldFiles.set(candidate.oldPath, candidate);
    if (candidate.newPath && candidate.change !== "deleted") newFiles.set(candidate.newPath, candidate);
  }
  const remap = <T extends { def?: ReviewViewHoverDef }>(entry: T): T => {
    if (!entry.def) return entry;
    const { fileId: _original, ...def } = entry.def;
    const baseSide = def.side === "base";
    const target = def.external ? undefined : (baseSide ? oldFiles : newFiles).get(def.path);
    const same = baseSide ? diff.baseSha === full.baseSha || target?.oldSameAsBase : diff.headSha === full.headSha || target?.newSameAsHead;
    const result = { ...entry };
    if (same) result.def = target ? { ...def, fileId: target.fileId } : def;
    else delete result.def;
    return result;
  };
  return {
    ...slice,
    tokens: slice.tokens.map(remap),
    ...(slice.oldTokens && { oldTokens: slice.oldTokens.map(remap) }),
    ...(slice.symbols && { symbols: Object.fromEntries(Object.entries(slice.symbols).map(([id, symbol]) => [id, remap(symbol)])) }),
  };
}
