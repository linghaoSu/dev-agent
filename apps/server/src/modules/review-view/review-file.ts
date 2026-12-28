import type { GitLabClient } from "@ci-agent/gitlab";

export const MAX_LINES_PER_READ = 200;

export function evidenceSourceWindow(startLine: number, endLine: number): { start: number; end: number } {
  const start = Math.max(1, startLine - 8);
  return { start, end: Math.min(endLine + 8, start + MAX_LINES_PER_READ - 1) };
}

export const DEFAULT_BLOB_MAX_BYTES = 5 * 1024 * 1024;

export async function readReviewFile(gitlab: Pick<GitLabClient, "downloadProjectFileRaw">,
  projectId: number, path: string, ref: string, maxBytes = DEFAULT_BLOB_MAX_BYTES, signal?: AbortSignal):
  Promise<{ kind: "lines"; lines: string[] } | { kind: "too_large"; maxBytes: number } | { kind: "binary" }> {
  const blob = signal ? await gitlab.downloadProjectFileRaw(projectId, path, ref, signal)
    : await gitlab.downloadProjectFileRaw(projectId, path, ref);
  const declared = blob.contentLength ? Number(blob.contentLength) : Number.NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    await blob.body?.cancel();
    return { kind: "too_large", maxBytes };
  }
  const content = await readUpTo(blob.body, maxBytes, signal);
  if (!content) return { kind: "too_large", maxBytes };
  // The diff (or the index) called it text, but the bytes at this sha may not be.
  if (content.includes(0)) return { kind: "binary" };
  return { kind: "lines", lines: splitLines(content.toString("utf8")) };
}

/** A file's lines as the diff counts them (`countLines`): a final newline does not start another line. */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

/** The whole body when it fits in `maxBytes`; otherwise undefined, with the download cancelled. */
export async function readUpTo(body: ReadableStream<Uint8Array> | null, maxBytes: number, signal?: AbortSignal): Promise<Buffer | undefined> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
