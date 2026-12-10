import { once } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createConnection, createServer as createTcpServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

const source = "/run/fixture";
const syntheticKey = "fixture-native-api-key";
const oauthToken = "fixture";
const oauthAccount = "fixture-native-oauth-account";
const oauthResponsePath = "/backend-api/codex/responses";
const model = "gpt-5.4";
const authority = "api.openai.com:443";
const answer = "SYNTHETIC_CONTROLLED_RESULT";
const terminalPrompts = new Set(["FIXTURE_PRIVATE_BEFORE", "FIXTURE_APPROVED_TURN",
  "FIXTURE_PRIVATE_AFTER", "FIXTURE_PARENT_STILL_WRITABLE"]);
export function stream(replyText = answer, responseModel = model) {
  const item = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: replyText, annotations: [] }] };
  const response = { id: "resp_fixture", object: "response", status: "completed", model: responseModel, output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    ...(replyText === answer ? [] : [
      { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
        part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: replyText },
      { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: replyText },
    ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const rebaseCallId = "call_fixture_rebase";
const pairedGitCallId = "call_fixture_paired_git";
const witnessPrompt = "FIXTURE_REBASE_SUBAGENT_INITIAL";
const witnessFollowupPrompt = "FIXTURE_REBASE_SUBAGENT_FOLLOWUP";
export function fixtureToolStream(command, callId, responseModel = model) {
  return toolStream("exec_command", callId, { cmd: command }, responseModel);
}
function toolStream(name, callId, args, responseModel = model, namespace) {
  const item = { id: `fc_${callId}`, type: "function_call", name, call_id: callId,
    ...(namespace ? { namespace } : {}), arguments: JSON.stringify(args), status: "completed" };
  const response = { id: `resp_fixture_${callId}`, object: "response", status: "completed", model: responseModel, output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
    { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const socksHello = Buffer.from([5, 1, 0]);
const socksHostname = Buffer.from("api.openai.com");
const socksReply = status => Buffer.from([5, status, 0, 1, 0, 0, 0, 0, 0, 0]);

function countDeniedHostname(hostname, wire) {
  const normalized = hostname.toLowerCase().replace(/[.]$/, "");
  if (normalized === "api.openai.com") wire.deniedExpectedModel++;
  else if (normalized === "ab.chatgpt.com") wire.deniedKnownTelemetry++;
  else if (normalized === "chatgpt.com" || normalized === "chat.openai.com") wire.deniedAlternateModel++;
  else wire.deniedOtherHostname++;
}

function createSocksResponder(upstream, wire, connections, oauth) {
  return createTcpServer(socket => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(3_000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let greeted = false;
    function deny(reason, reply = socksReply(2)) {
      wire.denied++;
      wire[reason]++;
      socket.end(reply);
    }
    function receive(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < socksHello.length) return;
        if (!buffer.subarray(0, socksHello.length).equals(socksHello)) {
          return deny("deniedProtocol", Buffer.from([5, 255]));
        }
        socket.write(Buffer.from([5, 0]));
        buffer = buffer.subarray(socksHello.length);
        greeted = true;
      }
      if (buffer.length < 5) return;
      if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0 || buffer[3] !== 3) {
        return deny("deniedProtocol");
      }
      const requestLength = 7 + buffer[4];
      if (buffer.length < requestLength) return;
      const hostname = buffer.subarray(5, requestLength - 2);
      if (!hostname.equals(socksHostname) && !(oauth && hostname.toString("ascii") === "chatgpt.com")) {
        countDeniedHostname(hostname.toString("ascii"), wire);
        return deny("deniedHostname");
      }
      if (buffer.readUInt16BE(requestLength - 2) !== 443) return deny("deniedPort");
      socket.pause();
      socket.off("data", receive);
      // Never pass a destination from a SOCKS frame to the host network.
      const fixture = createConnection(upstream.address().port, "127.0.0.1", () => {
        wire.connect++;
        socket.write(socksReply(0));
        if (buffer.length > requestLength) fixture.write(buffer.subarray(requestLength));
        socket.setTimeout(0);
        socket.pipe(fixture).pipe(socket);
      });
      fixture.on("error", () => socket.destroy());
      socket.on("close", () => fixture.destroy());
    }
    socket.on("data", receive);
  });
}

export async function startNativeWire(host = "0.0.0.0", { socks = false, rebase = false, oauth = false, subagents = false } = {}) {
  let responseCount = 0;
  const scopedTurns = new Map();
  const bothControlledTurns = Promise.withResolvers();
  const followupRelease = Promise.withResolvers();
  const followupThreads = new Set();
  const wire = {
    connect: 0, denied: 0, deniedProtocol: 0, deniedHostname: 0, deniedPort: 0,
    deniedExpectedModel: 0, deniedKnownTelemetry: 0, deniedAlternateModel: 0, deniedOtherHostname: 0,
    tls: 0, tlsErrors: 0, tlsHttp1OrDefault: 0, requests: 0, postResponses: 0,
    postModelMatch: 0, postResponseCreateType: 0, webttyRequests: 0, unauthorized: 0,
    rebaseToolCalls: 0, rebaseToolResults: 0,
    subagentSpawnCalls: 0, subagentInitialRequests: 0, subagentWaitCalls: 0, subagentFollowupCalls: 0,
    subagentFollowupRequests: 0, subagentFollowupThreads: 0, subagentFollowupReleased: 0, subagentFollowupResults: 0, subagentParentResults: 0,
    selectedTurnRequests: 0, selectedTurnMatches: 0, selectedTurnParentContinuations: 0,
    selectedTurnTuiModelMatches: 0, selectedTurnTuiPromptRequests: 0,
    canonicalAskRequests: 0, canonicalAskApprovedOnly: 0, canonicalAskExecutionTools: 0,
    oauthResponses: 0, oauthCanonicalAskRequests: 0,
    upgrades: 0, upgradeResponses: 0, upgradeAuthenticated: 0,
    upgradeWebSocket13: 0, upgradeUnexpectedBytes: 0, upgrade426Flushed: 0,
    upgradeCleanClose: 0, upgradeUncleanClose: 0,
  };
  const upstream = createTlsServer({
    key: readFileSync(`${source}/leaf.key`), cert: readFileSync(`${source}/leaf.pem`),
  }, async (request, reply) => {
    wire.requests++;
    const oauthResponse = oauth && request.url === oauthResponsePath;
    // PostgreSQL creates fixture credentials with CUIDs, which the gateway
    // accepts in the same path segment as UUIDs.
    const scopedControlled = /^\/proxy\/openai\/([A-Za-z0-9_-]{1,128})\/v1\/responses$/.exec(request.url ?? "");
    const token = request.headers.authorization;
    if (oauth && request.method === "GET" && request.url?.startsWith("/backend-api/wham/")) {
      if (token !== `Bearer ${oauthToken}`) return reply.writeHead(401).end();
      const accountCheck = request.url === "/backend-api/wham/accounts/check";
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(accountCheck
        ? { accounts: [{ id: oauthAccount, workspace_backend_origin: "https://chatgpt.com", account_routing_override: "NO_CONSTRAINT" }] }
        : {}));
    }
    if (request.url !== "/v1/responses" && !oauthResponse && !scopedControlled) return reply.writeHead(404).end();
    if (request.method === "GET") return reply.writeHead(426).end();
    if (request.method !== "POST") return reply.writeHead(405).end();
    wire.postResponses++;
    if (scopedControlled
      ? !/^Bearer ci-agent-task-[A-Za-z0-9_-]{43}$/.test(token ?? "")
      : oauthResponse
      ? token !== `Bearer ${oauthToken}` || request.headers["chatgpt-account-id"] !== oauthAccount
      : token !== `Bearer ${syntheticKey}`) {
      wire.unauthorized++;
      return reply.writeHead(401).end();
    }
    if (oauthResponse) wire.oauthResponses++;
    let bytes = 0;
    const body = [];
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return reply.writeHead(413).end();
      body.push(chunk);
    }
    if (!bytes) return reply.writeHead(400).end();
    if (scopedControlled) {
      const tokenHash = createHash("sha256").update(token.slice("Bearer ".length)).digest("hex");
      const old = scopedTurns.get(tokenHash);
      if (old && old.credentialId !== scopedControlled[1]) return reply.writeHead(401).end();
      scopedTurns.set(tokenHash, { credentialId: scopedControlled[1], requests: (old?.requests ?? 0) + 1 });
      if (scopedTurns.size === 2) bothControlledTurns.resolve();
      await Promise.race([bothControlledTurns.promise, delay(90_000, undefined, { ref: false })]);
      if (scopedTurns.size !== 2) return reply.writeHead(503).end();
    }
    // The complete bounded body is inspected only for fixed comparisons.
    // The counters never contain a prompt, header, hostname or model string.
    let replyText = oauthResponse ? JSON.stringify({ changeSummary: "Synthetic ordinary review", comments: [] }) : answer;
    let replyStream;
    let responseModel = model;
    try {
      const raw = Buffer.concat(body);
      const requestText = (request.headers["content-encoding"] === "zstd"
        ? zstdDecompressSync(raw, { maxOutputLength: 1024 * 1024 }) : raw).toString("utf8");
      const parsed = JSON.parse(requestText);
      if (parsed?.model === "gpt-6-sol") {
        responseModel = "gpt-6-sol";
        wire.selectedTurnTuiModelMatches++;
        const userMessage = parsed.input?.findLast(item => item.role === "user");
        if (userMessage?.content?.some(part => part.type === "input_text" && terminalPrompts.has(part.text))) {
          wire.selectedTurnTuiPromptRequests++;
        }
      }
      if (requestText.includes("WEBTTY_FIXTURE_REQUEST")) {
        wire.webttyRequests++;
        replyText = "WEBTTY_FIXTURE_RESPONSE";
      }
      if (Array.isArray(parsed?.input) && requestText.includes("WEBTTY_FIXTURE_REQUEST_GIT")) {
        const toolResult = parsed.input.findLast(item => item?.type === "function_call_output" && item.call_id === pairedGitCallId);
        const latestUser = parsed.input.findLast(item => item?.role === "user");
        if (toolResult && JSON.stringify(toolResult.output ?? "").includes("AX_PAIRED_GIT_DONE")) {
          replyText = "WEBTTY_FIXTURE_GIT_SUCCESS";
        } else if (!toolResult && latestUser?.content?.some(part => part.type === "input_text" && part.text === "WEBTTY_FIXTURE_REQUEST_GIT")) {
          replyStream = fixtureToolStream("git fetch origin HEAD && git push origin HEAD:refs/heads/paired-session-git-proof && printf 'AX_PAIRED_GIT_DONE\\n'",
            pairedGitCallId, responseModel);
        }
      }
      if (requestText.includes("FIXTURE_PUBLIC_FOLLOWUP")) {
        wire.selectedTurnRequests++;
        if (requestText.includes("FIXTURE_APPROVED_TURN") && requestText.includes(answer) &&
            !requestText.includes("FIXTURE_PRIVATE_BEFORE") && !requestText.includes("FIXTURE_PRIVATE_AFTER")) {
          wire.selectedTurnMatches++;
        }
      }
      if (requestText.includes("WEBTTY_FIXTURE_CANONICAL_ASK")) {
        wire.canonicalAskRequests++;
        if (oauthResponse) wire.oauthCanonicalAskRequests++;
        const tools = Array.isArray(parsed?.tools) ? parsed.tools : [];
        const execution = tools.some(tool => /exec|shell|terminal|patch|mcp|web_search|image/i.test(`${tool?.name ?? ""} ${tool?.type ?? ""}`));
        if (execution) wire.canonicalAskExecutionTools++;
        if (requestText.includes("WEBTTY_FIXTURE_REQUEST_EXPLICIT_APPROVAL") && requestText.includes("WEBTTY_FIXTURE_APPROVED_RESULT") &&
            !requestText.includes("WEBTTY_FIXTURE_REQUEST_ADJACENT_PRIVATE") && !requestText.includes("WEBTTY_FIXTURE_REQUEST_GIT")) {
          wire.canonicalAskApprovedOnly++;
          replyText = "WEBTTY_FIXTURE_CANONICAL_ANSWER_FROM_APPROVED_TURN";
        }
      } else if (parsed?.input?.findLast(item => item?.role === "user")?.content?.some(part => part.text === "WEBTTY_FIXTURE_REQUEST_EXPLICIT_APPROVAL")) {
        replyText = "WEBTTY_FIXTURE_APPROVED_RESULT";
      }
      if (requestText.includes("FIXTURE_PARENT_STILL_WRITABLE") &&
          requestText.includes("FIXTURE_PRIVATE_BEFORE") && requestText.includes("FIXTURE_PRIVATE_AFTER") &&
          !requestText.includes("FIXTURE_PUBLIC_FOLLOWUP")) {
        wire.selectedTurnParentContinuations++;
      }
      if (rebase && Array.isArray(parsed?.input)) {
        const returned = id => parsed.input.some(item => item?.type === "function_call_output" && item.call_id === id);
        const witness = subagents && parsed.input.some(item => item?.type === "agent_message" && item.recipient === "/root/witness");
        const target = requestText.match(/Frozen target commit: ([a-f0-9]{40})/)?.[1];
        if (witness) {
          if (requestText.includes(witnessFollowupPrompt)) {
            wire.subagentFollowupRequests++;
            const thread = request.headers["thread-id"];
            if (typeof thread !== "string" || !/^[a-f0-9-]{36}$/i.test(thread)) return reply.writeHead(422).end();
            followupThreads.add(thread);
            wire.subagentFollowupThreads = followupThreads.size;
            await Promise.race([followupRelease.promise, delay(150_000, undefined, { ref: false })]);
            if (!wire.subagentFollowupReleased) return reply.writeHead(503).end();
            if (reply.destroyed) return;
            wire.subagentFollowupResults++;
            replyText = "FIXTURE_PRIVATE_SUBAGENT_FOLLOWUP_RESULT";
          } else {
            wire.subagentInitialRequests++;
            replyText = "FIXTURE_PRIVATE_SUBAGENT_INITIAL_RESULT";
          }
        } else if (returned(rebaseCallId)) {
          const names = ["spawn_agent", "wait_agent", "followup_task"];
          const ids = names.map(name => `call_fixture_${name}`);
          const next = subagents ? ids.findIndex(id => !returned(id)) : -1;
          const args = [{ task_name: "witness", fork_turns: "none", message: witnessPrompt }, {}, { target: "witness", message: witnessFollowupPrompt }];
          if (next >= 0) {
            wire[["subagentSpawnCalls", "subagentWaitCalls", "subagentFollowupCalls"][next]]++;
            replyStream = toolStream(names[next], ids[next], args[next], responseModel, "collaboration");
          } else {
            if (subagents) wire.subagentParentResults++;
            replyText = "rebase 候选已准备: 本地变基已执行。";
          }
          if (!subagents || next === 0) wire.rebaseToolResults++;
        } else if (target && requestText.includes("The Worker publishes the verified source branch")) {
          wire.rebaseToolCalls++;
          replyStream = fixtureToolStream(`git rebase ${target}`, rebaseCallId);
        }
      }
      if (parsed?.model === model) wire.postModelMatch++;
      if (parsed?.type === "response.create") wire.postResponseCreateType++;
    } catch { /* Preserve the fixture's existing HTTP response. */ }
    responseCount++;
    reply.writeHead(200, { "content-type": "text/event-stream" }).end(replyStream ?? stream(replyText, responseModel));
  });
  upstream.on("secureConnection", socket => {
    wire.tls++;
    if (!socket.alpnProtocol || socket.alpnProtocol === "http/1.1") wire.tlsHttp1OrDefault++;
  });
  upstream.on("tlsClientError", () => wire.tlsErrors++);
  upstream.on("upgrade", (request, socket, head) => {
    wire.upgrades++;
    if (request.url === "/v1/responses") wire.upgradeResponses++;
    if (request.headers.authorization === `Bearer ${syntheticKey}`) wire.upgradeAuthenticated++;
    if (request.headers.upgrade?.toLowerCase() === "websocket" &&
        request.headers["sec-websocket-version"] === "13") wire.upgradeWebSocket13++;
    if (head.length) wire.upgradeUnexpectedBytes++;
    // This fixture keeps the previous explicit 426 and never claims to have
    // negotiated a WebSocket or observed any of its application messages.
    socket.on("error", () => socket.destroy());
    socket.once("close", hadError => {
      if (hadError) wire.upgradeUncleanClose++;
      else wire.upgradeCleanClose++;
    });
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => {
      wire.upgrade426Flushed++;
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const proxy = createHttpServer((request, reply) => {
    if (subagents && request.method === "POST" && request.url === "/release-subagent-followup") {
      if (wire.subagentFollowupThreads !== 1 || wire.subagentFollowupReleased) return reply.writeHead(409).end();
      wire.subagentFollowupReleased++;
      followupRelease.resolve();
      return reply.writeHead(204).end();
    }
    if (request.method === "GET" && request.url === "/diagnostics") {
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(wire));
    }
    if (request.method === "GET" && request.url === "/receipt") {
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ responseCount }));
    }
    if (request.method === "GET" && request.url === "/scoped-controlled-receipt") {
      const receipt = [...scopedTurns].map(([tokenHash, value]) => ({ tokenHash, ...value }));
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(receipt));
    }
    reply.writeHead(404).end();
  });
  proxy.on("connect", (request, socket, head) => {
    if (socks) return socket.destroy();
    socket.on("error", () => socket.destroy());
    // This test proxy cannot reach an upstream destination from user input. It
    // can connect only to its own in-process HTTPS fixture on loopback.
    if (request.url !== authority) {
      wire.denied++;
      const host = /^([A-Za-z0-9.-]+):(\d+)$/.exec(request.url ?? "")?.[1];
      if (host) countDeniedHostname(host, wire);
      return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    wire.connect++;
    const fixture = createConnection(upstream.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) fixture.write(head);
      socket.pipe(fixture).pipe(socket);
    });
    fixture.on("error", () => socket.destroy());
    socket.on("close", () => fixture.destroy());
  });
  const connections = new Set();
  const responder = socks ? createSocksResponder(upstream, wire, connections, oauth) : undefined;
  if (responder) {
    responder.listen(8080, host);
    await once(responder, "listening");
  }
  proxy.listen(socks ? 8081 : 8080, host);
  await once(proxy, "listening");
  return () => {
    for (const socket of connections) socket.destroy();
    responder?.close();
    proxy.closeAllConnections();
    upstream.closeAllConnections();
    proxy.close();
    upstream.close();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startNativeWire();
}
