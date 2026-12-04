import type { InteractiveProcessHandle } from "./agent-runner.ts";

export type TerminalResizeCapability =
  | { kind: "unavailable" }
  | {
    kind: "probe";
    prepare(signal?: AbortSignal): Promise<"native" | "legacy" | "verified-no-tty">;
    resize: NonNullable<InteractiveProcessHandle["resize"]>;
  };

/** Both operations must be present. A probe result describes the attached PTY, not the adapter alone. */
export function terminalResizeCapability(
  process: Pick<InteractiveProcessHandle, "prepareTerminalResize" | "resize">,
): TerminalResizeCapability {
  if (!process.prepareTerminalResize || !process.resize) return { kind: "unavailable" };
  const prepare = process.prepareTerminalResize.bind(process);
  return {
    kind: "probe",
    async prepare(signal) {
      const outcome = await prepare(signal);
      if (outcome === "verified-no-tty") return outcome;
      return outcome === true ? "native" : "legacy";
    },
    resize: process.resize.bind(process),
  };
}
