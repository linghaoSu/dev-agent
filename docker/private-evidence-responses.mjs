import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const maxPromptBytes = 128 * 1024;
const maxResponseBytes = 1024 * 1024;
const axRelay = process.argv[2] === "--ax-relay" ? new URL(process.argv[3]) : undefined;
const model = process.argv[2];
const streaming = !axRelay && process.argv[3] === "--stream";
const chunks = [];
let bytes = 0;
for await (const chunk of process.stdin) {
  bytes += chunk.length;
  if (bytes > maxPromptBytes + 128) process.exit(1);
  chunks.push(chunk);
}
const input = Buffer.concat(chunks).toString("utf8");
const separator = input.indexOf("\n");
const bearer = axRelay ? input : input.slice(0, separator);
const prompt = input.slice(separator + 1);
if (axRelay ? !/^aq1\.[A-Za-z0-9_-]{43}$/.test(bearer) :
    separator < 0 || !/^dq1\.[A-Za-z0-9_-]{43}$/.test(bearer) || !prompt.trim() ||
      Buffer.byteLength(prompt) > maxPromptBytes || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(model ?? "")) {
  process.exit(1);
}
const body = axRelay ? undefined : JSON.stringify(streaming ? {
  model, store: false, stream: true,
  instructions: "Answer only from the approved context supplied in this request.",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }],
} : { model, input: prompt, store: false });
const headers = { Authorization: `Bearer ${bearer}`,
  ...(streaming ? { Accept: "text/event-stream" } : {}),
  ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
};
try {
  const answer = await new Promise((resolve, reject) => {
    const options = { method: "POST", signal: AbortSignal.timeout(120_000), headers };
    const onResponse = response => {
      const json = /^application\/json(?:;|$)/i.test(response.headers["content-type"] ?? "");
      // The OAuth gateway can return completed SSE frames without a Content-Type.
      // When the request selected streaming, validate the frames and answer below.
      if (response.statusCode !== 200 || (!streaming && !json)) {
        response.destroy();
        return reject(new Error());
      }
      void (async () => {
        const received = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maxResponseBytes) throw new Error();
          received.push(chunk);
        }
        const payload = Buffer.concat(received, size).toString("utf8");
        let result;
        if (streaming) {
          for (const frame of payload.split(/\r?\n\r?\n/)) {
            const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            if (!data || data === "[DONE]") continue;
            const event = JSON.parse(data);
            if (event.type === "response.completed") result = event.response;
          }
        } else {
          result = JSON.parse(payload);
        }
        if (result?.status !== "completed" || !Array.isArray(result.output)) throw new Error();
        const texts = [];
        for (const item of result.output) {
          if (item?.type === "reasoning") continue;
          if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) throw new Error();
          for (const part of item.content) {
            if (part?.type !== "output_text" || typeof part.text !== "string") throw new Error();
            texts.push(part.text);
          }
        }
        const text = texts.join("\n").trim();
        if (!text || text.length > 24_000) throw new Error();
        return text;
      })().then(resolve, reject);
    };
    const call = axRelay
      ? (axRelay.protocol === "https:" ? httpsRequest : httpRequest)(axRelay, options, onResponse)
      : httpRequest({ ...options, socketPath: "/run/private-evidence.sock", path: "/v1/responses" }, onResponse);
    call.on("error", reject);
    call.end(body);
  });
  process.stdout.write(answer);
} catch {
  // The supervisor only receives the exit code, never upstream errors or input.
  process.exitCode = 1;
}
