import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { normalizePrivateQuestionStream } from "../../apps/server/src/modules/review-view/substrate-question-stream.ts";

// The hosted CLI must consume the actual bytes projected by the fixed OAuth gateway.
const message = (text: string, phase?: string) => ({ type: "message", role: "assistant", phase,
  content: [{ type: "output_text", text }] });
const upstream = [
  { type: "response.metadata", response_id: "resp_fixture", headers: { "OpenAI-Model": "discard" },
    metadata: { note: "discard" } },
  { type: "codex.response.metadata", metadata: { note: "discard" } },
  { type: "response.output_item.done", item: { type: "reasoning", summary: [] } },
  { type: "response.output_item.done", item: message("discard", "commentary") },
  { type: "response.output_item.done", item: message("Answer from the isolated fixture.") },
  { type: "response.completed", response: { id: "resp_fixture" } },
].map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
const stream = await normalizePrivateQuestionStream(new Response(upstream).body!, AbortSignal.timeout(5000), new Headers());
assert(stream);
const wire = await new Response(stream).text();
assert.doesNotMatch(wire, /discard|metadata|reasoning|commentary|usage/);
assert.deepEqual(wire.split("\n").filter(line => line.startsWith("event:")),
  ["event: response.output_item.done", "event: response.completed"]);
await writeFile(process.argv[2]!, wire, { flag: "wx" });
