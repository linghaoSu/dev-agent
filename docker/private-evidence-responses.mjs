import { request } from "node:http";

const maxPromptBytes = 128 * 1024;
const maxResponseBytes = 1024 * 1024;
const model = process.argv[2];
const chunks = [];
let bytes = 0;
for await (const chunk of process.stdin) {
  bytes += chunk.length;
  if (bytes > maxPromptBytes + 128) process.exit(1);
  chunks.push(chunk);
}
const input = Buffer.concat(chunks).toString("utf8");
const separator = input.indexOf("\n");
const bearer = input.slice(0, separator);
const prompt = input.slice(separator + 1);
if (separator < 0 || !/^dq1\.[A-Za-z0-9_-]{43}$/.test(bearer) ||
    !prompt.trim() || Buffer.byteLength(prompt) > maxPromptBytes ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(model ?? "")) process.exit(1);

const body = JSON.stringify({ model, input: prompt, store: false });
try {
  const answer = await new Promise((resolve, reject) => {
    const call = request({
      socketPath: "/run/private-evidence.sock", path: "/v1/responses", method: "POST",
      signal: AbortSignal.timeout(120_000),
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => {
      if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers["content-type"] ?? "")) {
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
        const result = JSON.parse(Buffer.concat(received, size).toString("utf8"));
        if (result.status !== "completed" || !Array.isArray(result.output)) throw new Error();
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
    });
    call.on("error", reject);
    call.end(body);
  });
  process.stdout.write(answer);
} catch {
  // The supervisor only receives the exit code, never upstream errors or input.
  process.exitCode = 1;
}
