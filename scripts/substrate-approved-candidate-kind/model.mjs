import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";

export const approvalFixtureMarker = "approved-native-implementation-e2e-fixture";
const callId = "call_fixture_approved_change";
const acknowledgement = "fixture-worktree-changed";
const command = "printf '%s\\n' 'approved-native-implementation-e2e-fixture' > acceptance.txt && printf '%s\\n' 'fixture-worktree-changed'";

function findCommand(tools) {
  for (const tool of tools ?? []) {
    if (tool?.type === "function" && tool.name === "exec_command") return tool;
    if (tool?.type !== "namespace" || typeof tool.name !== "string") continue;
    if (tool.tools?.some(entry => entry.type === "function" && entry.name === "exec_command")) {
      return { name: "exec_command", namespace: tool.name };
    }
  }
}

export function approvedModelFixture(body, model, reportsSuccess) {
  if (!Array.isArray(body?.input)) return undefined;
  const result = body.input.find(item => item.type === "function_call_output" && item.call_id === callId);
  if (result) {
    if (!JSON.stringify(result.output ?? "").includes(acknowledgement)) throw new Error("Fixture workspace command did not complete");
    return responseStream(reportsSuccess ? "实施候选已准备: 已完成合成文件修改。" : "无法安全修复: 需要进一步核对。", model, "fixture_approved_final");
  }
  if (!body.input.some(item => item.role === "user" && JSON.stringify(item.content).includes(approvalFixtureMarker))) return undefined;
  if (body.input.some(item => item.call_id === callId)) throw new Error("Missing fixture workspace command result");
  const tool = findCommand(body.tools);
  if (!tool) throw new Error("The stock Coding Agent did not advertise the fixture workspace command");
  const call = { id: "fc_fixture_approved_change", type: "function_call", call_id: callId, name: tool.name,
    ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify({ cmd: command, workdir: "/workspace" }) };
  const response = { id: "resp_fixture_approved_change", object: "response", status: "completed", model,
    output: [call], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
