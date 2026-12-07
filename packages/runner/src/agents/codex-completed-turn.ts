interface CodexTurnItem {
  type: string;
  content?: Array<{ type: string; text?: string }>;
  text?: string;
  phase?: string | null;
}

interface CodexTurn {
  id: string;
  status: string;
  items: CodexTurnItem[];
}

export interface CodexCompletedTurn {
  text: string;
  answer: string;
}

/** Project one explicitly selected turn from Codex's full turn list. */
export function projectCodexCompletedTurn(turns: readonly unknown[], turnId: string): CodexCompletedTurn | undefined {
  const turn = turns.find(candidate => {
    if (!candidate || typeof candidate !== "object") return false;
    return (candidate as Partial<CodexTurn>).id === turnId;
  }) as Partial<CodexTurn> | undefined;
  if (turn?.status !== "completed" || !Array.isArray(turn.items)) return undefined;

  const items = turn.items;
  const parts = items.flatMap(item => item?.type === "userMessage" && Array.isArray(item.content)
    ? item.content.filter(part => part?.type === "text").map(part => part.text)
    : []);
  if (parts.some(part => typeof part !== "string")) return undefined;
  const text = parts.join("\n");
  const replies = items.filter(item => item?.type === "agentMessage");
  const final = replies.filter(item => item.phase === "final_answer").at(-1);
  // Providers without phases retain the last unphased reply as the answer.
  const answer = final
    ? replies.slice(0, replies.indexOf(final) + 1)
      .filter(item => item.phase === "partial_answer" || item.phase === "final_answer")
      .map(item => item.text).join("\n")
    : replies.filter(item => item.phase == null).at(-1)?.text;
  if (!text.trim() || typeof answer !== "string" || !answer.trim()) return undefined;
  return { text, answer };
}
