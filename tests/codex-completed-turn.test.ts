import { describe, expect, it } from "vitest";
import { projectCodexCompletedTurn } from "../packages/runner/src/agents/codex-completed-turn.ts";

const selected = {
  id: "selected",
  status: "completed",
  items: [
    { type: "userMessage", content: [{ type: "text", text: "Approved question" }] },
    { type: "agentMessage", phase: "final_answer", text: "Approved answer" },
  ],
};

describe("Codex completed turn projection", () => {
  it("projects the selected text and final answer without neighboring turns or commentary", () => {
    const turn = { ...selected, items: [
      ...selected.items,
      { type: "commandExecution", aggregatedOutput: "Private command output" },
      { type: "agentMessage", phase: "commentary", text: "Private commentary" },
    ] };
    const turns = [{ ...selected, id: "before" }, turn, { ...selected, id: "after" }];

    expect(projectCodexCompletedTurn(turns, selected.id)).toEqual({
      text: "Approved question",
      answer: "Approved answer",
    });
  });

  it("requires a completed turn with an answer", () => {
    const commentary = { ...selected, items: [
      selected.items[0],
      { type: "agentMessage", phase: "commentary", text: "Progress only" },
    ] };

    expect(projectCodexCompletedTurn([selected], "missing")).toBeUndefined();
    expect(projectCodexCompletedTurn([{ ...selected, status: "inProgress" }], selected.id)).toBeUndefined();
    expect(projectCodexCompletedTurn([commentary], selected.id)).toBeUndefined();
  });
});
