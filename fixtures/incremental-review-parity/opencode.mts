import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { finalAssistantMessage, parseAgentTranscript } from "../../packages/shared/src/agent-transcript.ts";
import { parseReviewMessage } from "../../packages/shared/src/review-payload.ts";
import type { AgentLog, Task } from "../../packages/shared/src/types.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";

export const stockOpenCodeModel = "fixture/review";
export const stockOpenCodeVersion = "1.19.6";
const port = 14189;
const key = "synthetic-opencode-review-fixture-key";
const toolCallId = "call_review_checkout";
const payload = {
  changeSummary: "The synthetic calculation doubles its input.",
  comments: [{ category: "issue", severity: "High", title: "Check the doubled value", body: "Guard against inputs that overflow when doubled.",
    path: "src/calculate.ts", line: 2 }],
};

export async function stageStockOpenCodeAuth(root: string) {
  await writeCredentialMaterial(join(root, enforceCredentialId("opencode")), "opencode", "json",
    JSON.stringify({ fixture: { type: "api", key } }));
}

function assertFixtureHost(host: string) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert(/^(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}$/.test(host));
}

export async function startStockOpenCodeUpstream(host: string, head: string) {
  assertFixtureHost(host);
  let checkoutRequests = 0;
  let verifiedReviews = 0;
  let failure: string | undefined;
  const server = createServer(async (request, reply) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return reply.writeHead(404).end();
    if (request.headers.authorization !== `Bearer ${key}`) {
      failure ??= "synthetic credential was missing";
      return reply.writeHead(401).end();
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert(size <= 256 * 1024, "review fixture request exceeded its size bound");
        chunks.push(chunk);
      }
      const { model, messages, tools } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string; tools?: Array<{ function?: { name?: string } }>;
        messages: Array<{ role: string; tool_call_id?: string; content?: unknown }>;
      };
      assert.equal(model, "review");
      const output = messages.find(message => message.role === "tool" && message.tool_call_id === toolCallId);
      let delta: Record<string, unknown> = { content: "Synthetic review" };
      let finish = "stop";
      if (output) {
        assert(JSON.stringify(output.content).includes(head), "stock CLI did not read the pinned checkout");
        verifiedReviews++;
        delta = { content: JSON.stringify(payload) };
      } else if (tools?.some(tool => tool.function?.name === "bash")) {
        checkoutRequests++;
        delta = { tool_calls: [{ index: 0, id: toolCallId, type: "function", function: { name: "bash",
          arguments: JSON.stringify({ command: "git -c safe.directory=\"$PWD\" rev-parse HEAD", timeout: 10_000 }) } }] };
        finish = "tool_calls";
      }
      const frame = (delta: Record<string, unknown>, reason: string | null) => ({
        id: "chatcmpl_review", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: reason }],
      });
      const frames = [frame({ role: "assistant", ...delta }, null), frame({}, finish)];
      return reply.writeHead(200, { "Content-Type": "text/event-stream" })
        .end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
    } catch {
      failure ??= "invalid model request or pinned checkout evidence";
      return reply.writeHead(400).end();
    }
  });
  server.listen(port, host);
  await once(server, "listening");
  return {
    failureReceipt(task: Task, logs: AgentLog[]) {
      const output = logs.map(log => log.message.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
      const probe = /^opencode (auth check|preflight) failed with exit code (\d+)$/.exec(task.errorMessage ?? "");
      const count = /(?:^|\D)(\d+) credentials?\b/m.exec(output);
      return { checkoutRequests, verifiedReviews, failure, probeStage: probe?.[1], probeExit: probe?.[2],
        credentials: count ? Number(count[1]) : undefined, nativeAuthStoreListed: output.includes("opencode/auth.json"),
        missingExecutable: /not found|ENOENT/i.test(output), missingCredentials: output.includes("no credentials saved in auth.json"),
        nativeGitFailure: /dubious ownership|not a git repository|git auth preflight/i.test(output),
      };
    },
    assertReview(task: Task, logs: AgentLog[], note: string) {
      assert.equal(failure, undefined);
      assert.deepEqual({ checkoutRequests, verifiedReviews }, { checkoutRequests: 1, verifiedReviews: 1 });
      assert.equal(task.agent, "opencode");
      assert.equal(task.headSha, head);
      assert.equal(task.reviewParseFailure, undefined);
      assert(task.reviewExtractionFunnel?.parsedBlocks);
      const message = finalAssistantMessage(parseAgentTranscript(logs));
      assert(message);
      assert.deepEqual(parseReviewMessage(message)?.payload, payload);
      assert(note.includes(payload.changeSummary) && note.includes(payload.comments[0]!.title));
      return payload.comments[0]!;
    },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

// Both hosted images use the same stock release and provider configuration.
if (import.meta.main) {
  const [host, configPath, versionPath] = process.argv.slice(2);
  assert(host && configPath && versionPath);
  assertFixtureHost(host);
  await writeFile(configPath, JSON.stringify({ provider: { fixture: {
    npm: "@ai-sdk/openai-compatible", name: "Synthetic Review",
    options: { baseURL: `http://${host}:${port}/v1` },
    models: { review: { name: "Synthetic Review", tool_call: true, limit: { context: 64_000, output: 4_096 } } },
  } } }));
  await writeFile(versionPath, stockOpenCodeVersion);
}
