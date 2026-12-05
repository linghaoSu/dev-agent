import { createServer } from "node:http";
import { access } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { responseStream } from "./codex-responses-fixture.mjs";

const marker = "selected-old-side-synthetic-symbol";
const key = "synthetic-scoped-responses-key";

createServer(async (request, response) => {
  if (request.url === "/health") return response.writeHead(204).end();
  if (request.url !== "/v1/responses") return response.writeHead(404).end();
  if (request.method !== "POST") return response.writeHead(426).end();
  try {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
      if (text.length > 128 * 1024) return response.writeHead(413).end();
    }
    const parsed = JSON.parse(text);
    const granted = await access("/tmp/fixture-grant").then(() => true, () => false);
    const expectedBearer = granted && request.headers.authorization === `Bearer ${key}`;
    const hasEvidence = text.includes(marker) && !text.includes(key);
    const restrictedTools = !(parsed.tools ?? []).some(tool => tool.type !== "function" || tool.name !== "update_plan");
    if (!expectedBearer || !hasEvidence || !restrictedTools) {
      console.log(`rejected-fixture-request bearer=${expectedBearer} evidence=${hasEvidence} tools=${restrictedTools}`);
      return response.writeHead(400).end();
    }
    console.log("private-evidence-request-accepted");
    if (text.includes("fixture-no-answer")) {
      return response.writeHead(200, { "Content-Type": "text/event-stream" }).end(responseStream("", parsed.model));
    }
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await access("/tmp/release-provider").then(() => true, () => false)) {
        return response.writeHead(200, { "Content-Type": "text/event-stream" })
          .end(responseStream(`The fixed old-side symbol is ${marker}.`, parsed.model));
      }
      await setTimeout(100);
    }
    response.writeHead(504).end();
  } catch {
    response.writeHead(500).end();
  }
}).listen(8080, "0.0.0.0");
