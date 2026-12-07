import type { AgentName } from "@ci-agent/shared";
import { createTaskRedactor } from "@ci-agent/shared";
import type { AxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { credentialFilesFor, CURSOR_API_KEY_FILE } from "../../../credential-storage.ts";
import { axCredentialPrivatePath } from "../credentials/ax-credential-files.ts";
import type { AxGitMatch } from "./git-redaction.ts";

type Source = "stdout" | "stderr";
export interface AxSessionOutput {
  preview(source: Source, data: Buffer, final?: boolean): Promise<{ data: Buffer; heldBytes: number; commit: () => void }>;
}

/** Refresh known values before publishing bytes. Keep only a possible secret
 * prefix/UTF-8 tail, so ordinary terminal prompts do not wait for a newline.
 * Preview is committed only after the caller saves its corresponding offset. */
export function createAxSessionOutput(input: {
  guest: AxGuestClient; execution: AxExecution; agent: AgentName; secrets: string[]; readNativeFiles?: boolean;
  readGitMatch?: () => Promise<AxGitMatch | undefined>;
}): AxSessionOutput {
  const secrets = new Set(input.secrets);
  const pending: Record<Source, Buffer> = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  return { preview: async (source, data, final = false) => {
    const matchGit = await input.readGitMatch?.();
    for (const file of input.readNativeFiles === false ? [] : credentialFilesFor(input.agent)) {
      let raw: Buffer;
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of input.guest.readFile(input.execution.task,
          `${input.execution.directory}/private/${axCredentialPrivatePath(input.agent, file)}`)) {
          size += chunk.length;
          if (size > 1024 * 1024) throw new Error("AX Session credential exceeds its size limit");
          chunks.push(chunk);
        }
        raw = Buffer.concat(chunks);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === 5) continue;
        throw new Error("AX Session output credential refresh is unavailable");
      }
      if (input.agent === "cursor" && file === CURSOR_API_KEY_FILE) secrets.add(raw.toString("utf8").trim());
      else {
        let value: unknown;
        try { value = JSON.parse(raw.toString("utf8")); }
        catch { throw new Error("AX Session output credential refresh is invalid"); }
        collectSecrets(value, secrets);
      }
    }
    if (secrets.size > 10_000 || [...secrets].reduce((size, value) => size + Buffer.byteLength(value), 0) > 8 * 1024 * 1024) {
      throw new Error("AX Session credential redaction set exceeds its size limit");
    }
    const bytes = Buffer.concat([pending[source], data]);
    const tail = final ? 0 : utf8TailLength(bytes);
    const text = bytes.subarray(0, bytes.length - tail).toString("utf8");
    const values = [...secrets].flatMap(value => value.trim().length >= 12 ? [value.trim(), encodeURIComponent(value.trim())] : [])
      .sort((a, b) => b.length - a.length);
    let cursor = 0, output = "";
    while (cursor < text.length) {
      const rest = text.slice(cursor);
      if (values.some(value => value.length > rest.length && value.startsWith(rest))) {
        if (final) { output += "[REDACTED]"; cursor = text.length; }
        break;
      }
      const gitLength = matchGit?.(text, cursor, final);
      if (gitLength === "partial") break;
      const match = values.find(value => rest.startsWith(value));
      const redactedLength = Math.max(gitLength ?? 0, match?.length ?? 0);
      if (redactedLength) { output += "[REDACTED]"; cursor += redactedLength; continue; }
      output += text[cursor++];
    }
    const held = Buffer.concat([Buffer.from(text.slice(cursor)), bytes.subarray(bytes.length - tail)]);
    // No content is echoed on an oversized/malformed credential or stream.
    if (held.length > 1024 * 1024) throw new Error("AX Session output redaction buffer exceeds its size limit");
    return { data: Buffer.from(createTaskRedactor({ secrets }).redact(output)), heldBytes: held.length,
      commit: () => { pending[source] = held; } };
  } };
}

function collectSecrets(value: unknown, secrets: Set<string>, key = ""): void {
  if (typeof value === "string" && /token|key|secret|access|refresh|password|credential/i.test(key)) secrets.add(value);
  else if (value && typeof value === "object") for (const [field, item] of Object.entries(value)) collectSecrets(item, secrets, field);
}

function utf8TailLength(bytes: Buffer): number {
  if (!bytes.length) return 0;
  let start = bytes.length - 1;
  while (start >= 0 && bytes[start]! >= 0x80 && bytes[start]! <= 0xbf && bytes.length - start <= 4) start--;
  if (start < 0) return 0;
  const lead = bytes[start]!;
  const width = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
  return bytes.length - start < width ? bytes.length - start : 0;
}
