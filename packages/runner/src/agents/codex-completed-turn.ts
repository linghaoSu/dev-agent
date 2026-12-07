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

  const requests = turn.items.filter(item => item?.type === "userMessage");
  if (requests.length !== 1 || !Array.isArray(requests[0]?.content)) return undefined;
  const parts = requests[0].content.filter(part => part?.type === "text").map(part => part.text);
  if (!parts.length || parts.some(part => typeof part !== "string")) return undefined;
  const text = parts.join("\n");
  const replies = turn.items.filter(item => item?.type === "agentMessage");
  // Older frames omit phase. Commentary is never part of the projected answer.
  const final = replies.filter(item => item.phase === "final_answer");
  const legacyFinal = replies.length === 1 && replies[0]?.phase == null ? replies[0] : undefined;
  const answer = (final.at(-1) ?? legacyFinal)?.text;
  if (!text.trim() || typeof answer !== "string" || !answer.trim()) return undefined;
  return { text, answer };
}
