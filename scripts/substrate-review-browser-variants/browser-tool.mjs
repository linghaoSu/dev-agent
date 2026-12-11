const preview = "http://127.0.0.1:8080";
export const browserProofTitle = "Stock Codex Playwright proof";
const page = "<html><title>" + browserProofTitle + "</title><body>Public synthetic fixture</body></html>";
const server = "require('node:http').createServer((_req,res)=>res.end(" + JSON.stringify(page) + ")).listen(8080,'127.0.0.1')";
const command = [
  `node -e ${shell(server)} &`,
  "preview_pid=$!",
  'trap \'kill "$preview_pid"\' EXIT',
  "test ! -e /run/ci-agent-browser-artifacts",
  `node -e ${shell(`(async()=>{for(let i=0;i<20;i++){try{if((await fetch('${preview}')).ok)return}catch{} await new Promise(r=>setTimeout(r,100))}process.exitCode=1})()`)}`,
  "ci-agent-playwright open " + preview,
  "ci-agent-playwright title",
  "ci-agent-playwright shot browser-review-proof",
  "ci-agent-playwright end",
  "echo BROWSER_PROOF_COMPLETED",
].join("\n");

function shell(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function browserToolStream(model) {
  const item = { id: "fc_browser", type: "function_call", name: "exec_command", call_id: "call_browser",
    status: "completed", arguments: JSON.stringify({ cmd: "set -eu\n" + command, yield_time_ms: 10000 }) };
  const response = { id: "resp_browser", object: "response", status: "completed", model, output: [item] };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
