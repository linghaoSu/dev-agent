import { createHash } from "node:crypto";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { isAxReadFileNotFoundError } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";

const manifestPath = "/opt/ci-agent/codex-controlled-image-pins.json";
const pairedHelpers = [
  ["sessionAppServer", "/opt/ci-agent/ax-codex-session-server.mjs"],
  ["sessionExecutorRelay", "/opt/ci-agent/ax-codex-session-relay.mjs"],
] as const;

/** Older images lack the paired pins and are ineligible for the paired launch. */
export async function verifyPairedAxSessionImage(input: {
  guest: Pick<AxGuestClient, "readFile">; task: AxTaskRef; image: string; signal: AbortSignal;
}): Promise<boolean> {
  if (!/@sha256:[a-f0-9]{64}$/.test(input.image)) return false;
  const read = async (path: string) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of input.guest.readFile(input.task, path, input.signal)) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) throw new Error("AX paired Session image evidence exceeds its limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  let contents: Buffer;
  try { contents = await read(manifestPath); }
  catch (error) { if (isAxReadFileNotFoundError(error)) return false; throw error; }
  const manifest = JSON.parse(contents.toString("utf8"));
  if (pairedHelpers.every(([key]) => manifest[key] === undefined)) return false;
  if (manifest.version !== 1 || manifest.backend !== "ax") throw new Error("Invalid paired AX Session image manifest");
  for (const [key, path] of pairedHelpers) {
    const digest = manifest[key];
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
        createHash("sha256").update(await read(path)).digest("hex") !== digest) {
      throw new Error("AX paired Session image helper does not match its pin");
    }
  }
  return true;
}
