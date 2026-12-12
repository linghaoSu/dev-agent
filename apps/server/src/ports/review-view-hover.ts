/** Wire boundaries shared by the native extractor and its authenticated transport. */
export const VIEW_HOVER_AUDIENCE = "dev-agent-substrate-view-hover-v1";
export const VIEW_HOVER_INPUT_MAX_BYTES = 1024 * 1024;
export const VIEW_HOVER_RESULT_MAX_BYTES = 9 * 1024 * 1024;

export interface NativeHoverTarget {
  fileId: string;
  path: string;
  oldPath: string | null;
  lines: number[];
  addedLines: number[];
  deletedLines: number[];
}

export interface SubstrateViewHoverInput {
  runId: string;
  repositoryUrl: string;
  headSha: string;
  baseSha: string;
  targets: NativeHoverTarget[];
  maxTokensPerFile: number;
  fullFileMaxLines: number;
  budgetMs: number;
}

export type NativeHoverOutcome = { status: "ready"; result: unknown }
  | { status: "failed" | "workspace-dependencies-required" };

export interface NativeHoverProtocol {
  parseInput(value: unknown, gitlabOrigin: string): SubstrateViewHoverInput | undefined;
  parseResult(value: unknown, input: SubstrateViewHoverInput): NativeHoverOutcome | undefined;
}

export interface NativeViewHoverPort {
  readonly language?: "ts" | "go" | "vue";
  supports(task: import("@ci-agent/shared").Task): boolean;
  run(context: import("./task-handler.ts").TaskExecutionContext, input: {
    diff: import("@ci-agent/shared").DiffSnapshot;
    targets: readonly NativeHoverTarget[];
    maxTokensPerFile: number;
    fullFileMaxLines: number;
    budgetMs: number;
  }): Promise<NativeHoverOutcome>;
}
