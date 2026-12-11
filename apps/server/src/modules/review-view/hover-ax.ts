import { setTimeout as delay } from "node:timers/promises";

import { ScopedAxToolBusyError, type ContainerExecutionPort, type ScopedAxToolResult, type ScopedAxToolRun } from "../../ports/container-exec.ts";
import { HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../runner-image-paths.ts";
import type { ExtractorResult, HoverTarget } from "./hover-index.ts";
import {
  bundledHoverSnapshotRequest, parseBundledHoverSnapshotResult, supportsBundledTypescriptHover,
  EXTRACTOR_UNAVAILABLE, EXTRACT_SNAPSHOTS, MAX_RESULT_BYTES, REQUEST, RESULT, WORKSPACE_DEPENDENCIES_REQUIRED,
} from "./hover-bundled.ts";

export const supportsAxTypescriptHover = supportsBundledTypescriptHover;

export class AxHoverExtractorUnavailableError extends Error {
  constructor(message = "AX runner lacks the required hover diagnostic metadata") {
    super(message);
    this.name = "AxHoverExtractorUnavailableError";
  }
}
const TOOL_BUSY_RECHECK_MS = 2_000;

type HoverCheckout = Extract<NonNullable<ScopedAxToolRun["checkout"]>, { mergeRequest: unknown }>;

interface AxTypescriptHoverInput {
  project: ScopedAxToolRun["project"];
  mergeRequest: HoverCheckout["mergeRequest"];
  headSha: string;
  baseSha: string;
  targets: readonly HoverTarget[];
  maxTokensPerFile: number;
  fullFileMaxLines: number;
  budgetMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Analyze pinned TypeScript snapshots without installing project packages. */
export async function extractAxTypescriptHover(
  run: NonNullable<ContainerExecutionPort["scopedAxRun"]>,
  input: AxTypescriptHoverInput,
  runnerPaths = { extractor: HOVER_EXTRACTOR_PATH, fallbackTypescript: HOVER_FALLBACK_TYPESCRIPT_DIR },
): Promise<ExtractorResult> {
  if (!supportsAxTypescriptHover(input.targets)) {
    throw new Error("AX bundled hover requires TypeScript-only targets");
  }
  const request = bundledHoverSnapshotRequest(input);
  const deadlineAt = Date.now() + input.timeoutMs;
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const toolRequest: ScopedAxToolRun = {
    project: input.project, commit: input.headSha, checkout: { mergeRequest: input.mergeRequest,
      additionalCommits: request.base ? [input.baseSha] : [] },
    command: ["node", "--max-old-space-size=3072", "--input-type=commonjs", "-e", EXTRACT_SNAPSHOTS,
      "ax-hover-snapshots", runnerPaths.extractor, runnerPaths.fallbackTypescript],
    inputFiles: { [REQUEST]: Buffer.from(JSON.stringify(request)) }, outputFiles: [RESULT],
    timeoutMs: input.timeoutMs, deadlineAt, signal,
  };
  let outcome: ScopedAxToolResult;
  for (;;) {
    signal.throwIfAborted();
    try {
      outcome = await run(toolRequest);
      break;
    } catch (error) {
      if (!(error instanceof ScopedAxToolBusyError)) throw error;
      await delay(TOOL_BUSY_RECHECK_MS, undefined, { signal });
    }
  }
  if (outcome.timedOut) throw new Error("AX hover extraction timed out");
  if (outcome.exitCode === EXTRACTOR_UNAVAILABLE) throw new AxHoverExtractorUnavailableError();
  if (outcome.exitCode === WORKSPACE_DEPENDENCIES_REQUIRED) {
    throw new AxHoverExtractorUnavailableError("AX hover requires installed workspace dependencies");
  }
  const bytes = outcome.files.get(RESULT);
  if (outcome.exitCode !== 0 || !bytes || bytes.byteLength > MAX_RESULT_BYTES) throw new Error("AX hover extraction did not return its result");
  return parseBundledHoverSnapshotResult(bytes, !!request.base);
}
