import type { AgentInputWriter } from "../../ports/task-handler.ts";
import { REVIEW_VIEW_COMPARE_INPUT_DIR, REVIEW_VIEW_COMPARE_INPUT_FILE } from "../../prompt-contract.ts";

export const nativeViewExplanationInputBytes = 512 * 1024;

export function captureNativeViewExplanation(headSha: string) {
  let content: { text: string; fromId: string; toId: string } | undefined;
  const inputs: AgentInputWriter = {
    async writeFiles(directory, files, remove, round) {
      const text = files[REVIEW_VIEW_COMPARE_INPUT_FILE];
      if (directory !== REVIEW_VIEW_COMPARE_INPUT_DIR || Object.keys(files).length !== 1 || typeof text !== "string"
        || remove?.length || round !== undefined || content !== undefined || Buffer.byteLength(text) > nativeViewExplanationInputBytes) {
        throw new Error("Native comparison requires one bounded compare.json file");
      }
      const value = JSON.parse(text) as { from?: { viewId?: string }; to?: { viewId?: string; headSha?: string } };
      const fromId = value?.from?.viewId;
      const toId = value?.to?.viewId;
      if (value?.to?.headSha !== headSha || !fromId || !toId || fromId === toId) {
        throw new Error("Native comparison input disagrees with the pinned views");
      }
      content = { text, fromId, toId };
    },
  };
  return {
    inputs,
    read() {
      if (content === undefined) throw new Error("Native comparison did not prepare its input");
      return content;
    },
  };
}
