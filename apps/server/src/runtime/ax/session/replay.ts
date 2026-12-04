import { StringDecoder } from "node:string_decoder";
import type { AxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { SessionTerminalReplay } from "../../../session-terminal-replay.ts";

/** The Session PTY writes terminal controls to stdout. Rebuild modes only:
 * historical text may contain a token rotated before the new observer started. */
export async function readAxSessionTerminalModes(input: {
  guest: Pick<AxGuestClient, "readFile">; execution: AxExecution; offset: number; signal?: AbortSignal;
}): Promise<string> {
  if (!Number.isSafeInteger(input.offset) || input.offset < 0) throw new Error("Invalid AX Session replay offset");
  if (!input.offset) return "";
  const replay = new SessionTerminalReplay(), decoder = new StringDecoder("utf8");
  let remaining = input.offset;
  for await (const chunk of input.guest.readFile(input.execution.task, `${input.execution.directory}/stdout.log`, input.signal)) {
    const bytes = chunk.subarray(0, remaining);
    replay.append(decoder.write(bytes));
    remaining -= bytes.length;
    if (!remaining) break;
  }
  if (remaining) throw new Error("AX Session output is shorter than its saved terminal offset");
  replay.append(decoder.end());
  return replay.modes();
}
