export const childPrompt = "Hosted independent child receipt 791e26";

export function spawnProofChild(model) {
  const item = { id: "fc_fixture_spawn", type: "function_call", namespace: "multi_agent_v1", name: "spawn_agent",
    call_id: "call_fixture_child", status: "completed", arguments: JSON.stringify({ message: childPrompt, fork_context: false }) };
  const response = { id: "resp_fixture_spawn", object: "response", status: "completed", model, output: [item] };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
