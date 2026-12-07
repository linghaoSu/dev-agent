import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer as createTcpServer, type Socket } from "node:net";

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)("ws");
const accountFields = new Set(["account", "requiresOpenaiAuth"]);
const bootstrapReads = new Set(["initialize", "initialized", "model/list", "skills/list", "account/rateLimits/read"]);
const requirementsRead = "configRequirements/read";
const threadOperations = new Set(["thread/read", "thread/resume", "thread/turns/list", "thread/items/list", "turn/start"]);

type TextInput = { type: "text"; text: string };

function textInput(input: unknown): input is TextInput[] {
  return Array.isArray(input) && input.length > 0 &&
    input.every(item => item?.type === "text" && typeof item.text === "string");
}

type Request = { id?: string | number; method: string; params?: Record<string, unknown> };

function requestFrom(bytes: Buffer): Request | undefined {
  try {
    const value = JSON.parse(bytes.toString());
    if (typeof value?.method !== "string" || (value.id !== undefined && typeof value.id !== "number" && typeof value.id !== "string")) return;
    if (value.params !== undefined && (value.params === null || typeof value.params !== "object" || Array.isArray(value.params))) return;
    return value;
  } catch {
    return undefined;
  }
}

function authorized(request: Request, threadId: string, workspace: string): boolean {
  if (request.method === "config/read") {
    return request.params?.cwd == null || request.params.cwd === workspace;
  }
  if (request.method === requirementsRead) return request.params === undefined;
  if (bootstrapReads.has(request.method) || request.method === "account/read") return true;
  if (!threadOperations.has(request.method) || request.params?.threadId !== threadId) return false;
  if (request.method === "turn/start") return textInput(request.params.input);
  if (request.method !== "thread/resume") return true;
  // The stored thread decides its provider and executor. Do not forward launch overrides.
  const { cwd, path, history, runtimeWorkspaceRoots } = request.params;
  return (cwd == null || cwd === workspace) && path == null && history == null && runtimeWorkspaceRoots == null;
}

async function listen(server: ReturnType<typeof createTcpServer>): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

/** Terminate both WebSocket connections on the trusted CI host. Guest relays carry TCP bytes only. */
export async function startScopedWebttyProxy(threadId: string, workspacePath: string) {
  assert(authorized({ method: "thread/read", params: { threadId } }, threadId, workspacePath));
  assert(authorized({ method: "thread/resume", params: { threadId, cwd: workspacePath, path: null, history: null } }, threadId, workspacePath));
  assert(!authorized({ method: "thread/read", params: { threadId: "different-fixture-thread" } }, threadId, workspacePath));
  assert(!authorized({ method: "thread/resume", params: { threadId, cwd: "/other-workspace" } }, threadId, workspacePath));
  assert(!authorized({ method: "account/logout" }, threadId, workspacePath));
  assert(!authorized({ method: "turn/start", params: { threadId, input: [{ type: "localImage" }] } }, threadId, workspacePath));
  const frontend = createServer();
  const backend = createTcpServer();
  const server = new WebSocketServer({ server: frontend, maxPayload: 128 * 1024 });
  const connection = once(backend, "connection") as Promise<[Socket]>;
  const [frontendPort, backendPort] = await Promise.all([listen(frontend), listen(backend)]);
  const workspace = connect(frontendPort, "127.0.0.1");
  const upstreamRequests = new Map<string | number, string>();
  const forwarded = new Map<string, number>();
  const denied = new Set<string>();
  let localConfigReads = 0;
  let localRequirementsReads = 0;
  let upstream: InstanceType<typeof WebSocket> | undefined;
  let accepted: Socket | undefined;
  void connection.then(([socket]) => { accepted = socket; });
  workspace.on("error", () => workspace.destroy());
  server.once("connection", (downstream: InstanceType<typeof WebSocket>) => {
    upstream = new WebSocket("ws://127.0.0.1:" + backendPort, { maxPayload: 128 * 1024 });
    const queued: string[] = [];
    upstream.on("open", () => {
      for (const message of queued) upstream!.send(message);
      queued.length = 0;
    });
    downstream.on("message", (bytes: Buffer, isBinary: boolean) => {
      const request = isBinary ? undefined : requestFrom(bytes);
      if (!request) return downstream.close(1008, "Invalid terminal request");
      if (!authorized(request, threadId, workspacePath)) {
        // Retain no method arguments or unrecognized caller-supplied strings.
        denied.add(request.method === "config/read" ? "workspace-scope" :
          threadOperations.has(request.method) ? "thread-scope" : "operation");
        if (request.id !== undefined) downstream.send(JSON.stringify({
          jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unavailable in this terminal session" },
        }));
        return;
      }
      if (request.method === "config/read") {
        // This generated fixture directory is explicitly trusted by the CI scenario.
        // The workspace client never receives the credential Guest's configuration.
        if (request.id !== undefined) {
          localConfigReads += 1;
          const projects = request.params?.cwd === workspacePath ?
            { [workspacePath]: { trust_level: "trusted" } } : {};
          downstream.send(JSON.stringify({
            jsonrpc: "2.0", id: request.id, result: { config: { projects }, origins: {}, layers: [] },
          }));
        }
        return;
      }
      if (request.method === requirementsRead) {
        // The isolated fixture has no managed requirements. Keep the upstream
        // deployment policy out of the workspace terminal's bootstrap response.
        if (request.id !== undefined) {
          localRequirementsReads += 1;
          downstream.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { requirements: null } }));
        }
        return;
      }
      if (request.id !== undefined) upstreamRequests.set(request.id, request.method);
      forwarded.set(request.method, (forwarded.get(request.method) ?? 0) + 1);
      let message: string;
      if (request.method === "account/read") {
        message = JSON.stringify({ ...request, params: { refreshToken: false } });
      } else if (request.method === "thread/resume") {
        message = JSON.stringify({ ...request, params: {
          threadId,
          ...(request.params?.excludeTurns === true ? { excludeTurns: true } : {}),
        } });
      } else if (request.method === "turn/start" && textInput(request.params?.input)) {
        message = JSON.stringify({ ...request, params: {
          threadId,
          input: request.params.input.map(({ text }) => ({ type: "text", text, text_elements: [] })),
        } });
      } else {
        message = JSON.stringify(request);
      }
      if (upstream!.readyState === WebSocket.OPEN) upstream!.send(message);
      else if (queued.length < 16) queued.push(message);
      else downstream.close(1008, "Terminal startup queue exceeded");
    });
    upstream.on("message", (bytes: Buffer, isBinary: boolean) => {
      if (isBinary || downstream.readyState !== WebSocket.OPEN) return;
      let frame;
      try { frame = JSON.parse(bytes.toString()); }
      catch { downstream.close(1011, "Invalid terminal backend response"); return; }
      const method = upstreamRequests.get(frame.id);
      if (method) upstreamRequests.delete(frame.id);
      if (method === "account/read" && frame.result) {
        frame.result = Object.fromEntries(Object.entries(frame.result).filter(([key]) => accountFields.has(key)));
      }
      downstream.send(JSON.stringify(frame));
    });
    upstream.on("error", () => downstream.close(1011, "Terminal backend unavailable"));
    upstream.on("close", () => downstream.close());
    downstream.on("error", () => upstream?.terminate());
    downstream.on("close", () => upstream?.terminate());
  });
  return {
    workspace,
    credential: connection.then(([socket]) => socket),
    receipt: () => ({ forwarded: Object.fromEntries(forwarded), denied: [...denied].sort(), localConfigReads, localRequirementsReads }),
    close() {
      workspace.destroy();
      accepted?.destroy();
      upstream?.terminate();
      for (const client of server.clients) client.terminate();
      server.close();
      frontend.close();
      backend.close();
    },
  };
}
