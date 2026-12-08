import { isNonZeroAxUuid } from "@ci-agent/runner/src/ax/client.ts";

type RecordValue = Record<string, unknown>;
type RequestId = string | number;
type Request = { id?: RequestId; method: string; params?: RecordValue };
type Decision = { forward: Request } | { id: RequestId; result: unknown } | { denied: true };

type Options = {
  workspace: string;
  executorId: string;
  threadId?: string;
  allowWorkspaceTrust?: true;
  onCompletedTurn?: (threadId: string, turnId: string) => void;
  assertOwner(): Promise<void>;
  projectTrust(): Promise<"trusted" | "untrusted" | undefined>;
  requirements(): Promise<RecordValue | null>;
};

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

function userText(value: unknown) {
  if (!Array.isArray(value) || !value.length || !value.every(item => record(item) && item.type === "text" && boundedText(item.text, 100_000))) {
    return undefined;
  }
  return value.map(item => ({ type: "text", text: item.text, text_elements: [] }));
}

export function createAxCodexSessionPolicy(options: Options) {
  const { workspace, executorId } = options;
  if (!/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(workspace) ||
      [".", ".."].includes(workspace.split("/").at(-1)!) || !boundedText(executorId, 128) ||
      (options.threadId !== undefined && !isNonZeroAxUuid(options.threadId))) throw new Error("Invalid AX Codex session scope");
  const environments = [{ environmentId: executorId, cwd: workspace }];
  const denied = { denied: true } as const;
  const threadEvents = new Set([
    "thread/started", "thread/status/changed", "thread/name/updated", "thread/tokenUsage/updated",
    "turn/started", "turn/completed", "turn/diff/updated", "turn/plan/updated",
    "item/started", "item/completed", "item/agentMessage/delta", "item/plan/delta",
    "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "item/mcpToolCall/progress",
  ]);
  let threadId = options.threadId;
  let pendingStartId: RequestId | undefined;
  let workspaceTrusted = false;
  const currentTrust = () => workspaceTrusted ? "trusted" : options.projectTrust();
  const workspaceTrustKey = `projects.${JSON.stringify(workspace)}.trust_level`;

  return {
    assertOwner: options.assertOwner,
    async canDeliverEvent(method: string, params: unknown) {
      await options.assertOwner();
      if (!threadId || !threadEvents.has(method) || !record(params) ||
          (params.threadId !== threadId && !(method === "thread/started" && record(params.thread) && params.thread.id === threadId))) return false;
      if (method === "turn/completed" && record(params.turn) && params.turn.status === "completed" && isNonZeroAxUuid(params.turn.id)) {
        options.onCompletedTurn?.(threadId, params.turn.id);
      }
      return true;
    },
    async authorize(value: unknown): Promise<Decision> {
      await options.assertOwner();
      if (!record(value) || typeof value.method !== "string" ||
          (value.id !== undefined && !boundedText(value.id, 128) && !Number.isSafeInteger(value.id)) ||
          (value.params !== undefined && !record(value.params))) return denied;
      const { id, method, params = {} } = value as Request;
      const forward = (parameters: RecordValue = {}) => ({ forward: { ...(id === undefined ? {} : { id }), method, params: parameters } });
      if (method === "initialized" && id === undefined) return { forward: { method } };
      if (id === undefined) return denied;
      if (method === "initialize") return forward({ clientInfo: { name: "dev-agent-webtty", version: "1" }, capabilities: { experimentalApi: true } });
      if (method === "account/read") return forward({ refreshToken: false });
      if (method === "model/list") return forward({ includeHidden: false });
      if (method === "configRequirements/read") return { id, result: { requirements: await options.requirements() } };
      if (method === "config/read") {
        if (params.cwd != null && params.cwd !== workspace) return denied;
        const trust = params.cwd === workspace ? await currentTrust() : undefined;
        return { id, result: { config: { projects: trust ? { [workspace]: { trust_level: trust } } : {} }, origins: {}, layers: [] } };
      }
      if (method === "config/batchWrite" && options.allowWorkspaceTrust &&
          params.filePath == null && params.expectedVersion == null && params.reloadUserConfig === true &&
          Array.isArray(params.edits) && params.edits.length === 1) {
        const edit = params.edits[0];
        if (record(edit) && edit.keyPath === workspaceTrustKey && edit.value === "trusted" && edit.mergeStrategy === "replace") {
          return forward({ edits: [{ keyPath: workspaceTrustKey, value: "trusted", mergeStrategy: "replace" }], reloadUserConfig: true });
        }
        return denied;
      }
      if (method === "thread/start" && !threadId && (params.cwd == null || params.cwd === workspace)) {
        if (await currentTrust() !== "trusted" || threadId || pendingStartId !== undefined) return denied;
        pendingStartId = id;
        return forward({ cwd: workspace, environments });
      }
      if (!threadId || params.threadId !== threadId) return denied;
      if (method === "thread/read") return forward({ threadId, includeTurns: params.includeTurns === true });
      if (method === "thread/resume") {
        if ((params.cwd != null && params.cwd !== workspace) || params.path != null || params.history != null ||
            await currentTrust() !== "trusted") return denied;
        return forward({ threadId, excludeTurns: params.excludeTurns === true });
      }
      if (method === "thread/turns/list" || method === "thread/items/list") {
        const cursor = boundedText(params.cursor, 4096) ? params.cursor : undefined;
        const limit = typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, 100) : undefined;
        const sortDirection = params.sortDirection === "asc" || params.sortDirection === "desc" ? params.sortDirection : undefined;
        const turnId = method === "thread/items/list" && boundedText(params.turnId, 128) ? params.turnId : undefined;
        return forward({ threadId, cursor, limit, sortDirection, turnId });
      }
      if (method === "turn/start") {
        const input = userText(params.input);
        if (input && await currentTrust() === "trusted") return forward({ threadId, input, cwd: workspace, environments });
      }
      if (method === "turn/interrupt" && boundedText(params.turnId, 128)) return forward({ threadId, turnId: params.turnId });
      return denied;
    },
    confirmWorkspaceTrust(result: unknown) {
      if (!options.allowWorkspaceTrust || !record(result) || result.status !== "ok" || !boundedText(result.version, 256)) {
        throw new Error("AX Codex workspace trust write is unconfirmed");
      }
      workspaceTrusted = true;
      return { status: "ok", version: result.version, filePath: `${workspace}/.codex/config.toml` };
    },
    /** Only the trusted upstream handler can associate a new native thread. */
    async confirmStartedThread(id: RequestId, result: unknown) {
      await options.assertOwner();
      if (pendingStartId === undefined || id !== pendingStartId || threadId || !record(result) || !record(result.thread) ||
          (result.cwd ?? result.thread.cwd) !== workspace || !isNonZeroAxUuid(result.thread.id)) {
        throw new Error("AX Codex session returned an unbound thread");
      }
      threadId = result.thread.id;
      pendingStartId = undefined;
      return threadId;
    },
  };
}
