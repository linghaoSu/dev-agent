import type { createAxCodexSessionPolicy } from "./codex-session-policy.ts";

type Policy = ReturnType<typeof createAxCodexSessionPolicy>;
type Id = string | number;
type Message = { id?: Id; method?: string; params?: unknown; result?: unknown; error?: unknown };
type Socket = {
  readyState: number;
  bufferedAmount: number;
  on(event: "message", handler: (body: Buffer, binary: boolean) => void): unknown;
  on(event: "error" | "close", handler: () => void): unknown;
  send(body: string, callback: (error?: Error) => void): void;
  terminate(): void;
};

const maxClientBytes = 128 * 1024;
const maxNativeBytes = 16 * 1024 * 1024;
const maxPending = 32;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse(body: Buffer, binary: boolean, limit: number): Message | undefined {
  if (binary || body.byteLength > limit) return undefined;
  try {
    const value = JSON.parse(body.toString());
    if (!record(value) ||
        (value.id !== undefined && (typeof value.id !== "string" && !Number.isSafeInteger(value.id))) ||
        (value.method !== undefined && typeof value.method !== "string")) return undefined;
    return value as Message;
  } catch {
    return undefined;
  }
}

function publicAccount(result: unknown) {
  if (!record(result)) return { account: null, requiresOpenaiAuth: true };
  const account = record(result.account) ? result.account : undefined;
  return {
    account: account?.type === "chatgpt" && typeof account.planType === "string"
      ? { type: "chatgpt", email: null, planType: account.planType, workspaceName: null }
      : account?.type === "apiKey" ? { type: "apiKey" } : null,
    requiresOpenaiAuth: result.requiresOpenaiAuth === true,
  };
}

/** Both sockets are terminated on the trusted host. A workspace sends no raw
 * protocol traffic to the credential Guest. */
export function bindAxCodexSessionChannel(input: { workspace: Socket; native: Socket; policy: Policy; signal: AbortSignal }) {
  const { workspace, native, policy, signal } = input;
  const pending = new Map<Id, string>();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", stop);
    workspace.terminate();
    native.terminate();
  };
  const send = (socket: Socket, value: Message, limit: number) => {
    if (stopped) return;
    const body = JSON.stringify({ jsonrpc: "2.0", ...value });
    if (socket.readyState !== 1 || socket.bufferedAmount + Buffer.byteLength(body) > limit) {
      stop();
      return;
    }
    socket.send(body, error => { if (error) stop(); });
  };

  let inboundQueued = 0;
  let outboundQueued = 0;
  let inbound = Promise.resolve();
  let outbound = Promise.resolve();
  workspace.on("message", (body, binary) => {
    if (stopped) return;
    if (inboundQueued >= maxPending) return stop();
    inboundQueued += 1;
    inbound = inbound.then(async () => {
      if (stopped) return;
      const message = parse(body, binary, maxClientBytes);
      if (!message || (message.id !== undefined && pending.has(message.id))) return stop();
      const decision = await policy.authorize(message);
      if ("denied" in decision) {
        if (message.id !== undefined) send(workspace, { id: message.id,
          error: { code: -32601, message: "Unavailable in this terminal session" } }, maxNativeBytes);
      } else if ("result" in decision) {
        send(workspace, { id: decision.id, result: decision.result }, maxNativeBytes);
      } else {
        const { id, method } = decision.forward;
        if (id !== undefined) {
          if (pending.has(id) || pending.size >= maxPending) return stop();
          pending.set(id, method);
        }
        send(native, decision.forward, maxClientBytes);
      }
    }).catch(stop).finally(() => { inboundQueued -= 1; });
  });
  native.on("message", (body, binary) => {
    if (stopped) return;
    if (outboundQueued >= maxPending) return stop();
    outboundQueued += 1;
    outbound = outbound.then(async () => {
      if (stopped) return;
      const packet = parse(body, binary, maxNativeBytes);
      if (!packet) return stop();
      if (packet.method !== undefined) {
        if (packet.id === undefined && await policy.canDeliverEvent(packet.method, packet.params)) {
          send(workspace, { method: packet.method, params: packet.params }, maxNativeBytes);
        }
        return;
      }
      if (packet.id === undefined) return;
      const method = pending.get(packet.id);
      if (!method) return;
      pending.delete(packet.id);
      await policy.assertOwner();
      if (packet.error !== undefined) {
        // Native can allocate a thread before its reply fails. A replacement
        // channel must establish its own thread binding.
        if (method === "thread/start") return stop();
        send(workspace, { id: packet.id, error: { code: -32000, message: "Native terminal request failed" } }, maxNativeBytes);
      } else {
        if (method === "thread/start") await policy.confirmStartedThread(packet.id, packet.result);
        const result = method === "account/read" ? publicAccount(packet.result)
          : method === "config/batchWrite" ? policy.confirmWorkspaceTrust(packet.result) : packet.result;
        send(workspace, { id: packet.id, result }, maxNativeBytes);
      }
    }).catch(stop).finally(() => { outboundQueued -= 1; });
  });
  workspace.on("close", stop);
  workspace.on("error", stop);
  native.on("close", stop);
  native.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return { close: stop };
}
