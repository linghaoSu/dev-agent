/** A deterministic Responses event stream for the real Codex client. */
export function responseStream(answer, model, id = "fixture") {
  const item = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: answer, annotations: [] }] };
  const response = { id: `resp_${id}`, object: "response", status: "completed", model, output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
