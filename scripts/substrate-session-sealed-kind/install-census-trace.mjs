import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = "/opt/ci-agent/session";
function patch(file, edits, prepend = "") {
  const path = join(directory, file);
  let text = readFileSync(path, "utf8");
  for (const [before, after] of edits) {
    if (text.split(before).length !== 2) throw new Error(`Pinned fixture trace seam changed in ${file}`);
    text = text.replace(before, after);
  }
  writeFileSync(path, prepend + text);
}
const traceImport = 'import { traceCensus } from "./fixture-census-trace.mjs";\n';
patch("codex-session-observer.ts", [
  ['if (message.error) request?.reject(new Error("Codex census RPC failed"));',
    `if (message.error) {
      const code = record(message.error)?.code;
      traceCensus("rpc-error=" + (typeof code === "number" && Number.isSafeInteger(code) && code >= -32768 && code <= 0 ? code : "unknown"));
      request?.reject(new Error("Codex census RPC failed"));
    }`],
  ['this.sendNative(JSON.stringify({ id, method, params })).catch(pending.reject)',
    '(traceCensus("rpc " + method), this.sendNative(JSON.stringify({ id, method, params }))).catch(pending.reject)'],
  ['if (!this.connected || !census || this.temporaryStarts.size > 0 || signal.aborted) return unknown;',
    'if (!this.connected || !census || this.temporaryStarts.size > 0 || signal.aborted) { traceCensus(!this.connected ? "observer-disconnected" : !census ? "observer-root-unavailable" : this.temporaryStarts.size > 0 ? "observer-ephemeral-start-pending" : "observer-signal-aborted"); return unknown; }'],
  ['const params = record(request.params);', `const params = record(request.params);
    if (request.method === "thread/unsubscribe") traceCensus(params?.threadId === this.rootThreadId ? "unsubscribe-root"
      : isUuid(params?.threadId) ? "unsubscribe-other-valid" : "unsubscribe-other-invalid");
    if (request.method === "thread/resume") traceCensus(params?.threadId === this.rootThreadId ? "resume-root" : "resume-other");
    if (request.method === "thread/start") traceCensus(params?.ephemeral === true && this.rootThreadId
      ? "start-ephemeral-with-bound-root" : params?.ephemeral === true ? "start-ephemeral-without-bound-root"
      : this.rootThreadId ? "start-durable-with-bound-root" : "start-root-request");
    if (request.method === "thread/fork") traceCensus("fork-root-request");`],
  ['const thread = record(record(message.result)?.thread);', `const result = record(message.result);
      const thread = record(result?.thread);
      if (opening.threadId && thread?.id === opening.threadId && thread.parentThreadId === null &&
        thread.cwd === this.workspace && !message.error) {
        const sandbox = record(result?.sandbox);
        traceCensus(result?.approvalPolicy === "never" && sandbox?.type === "workspaceWrite" && sandbox.networkAccess === true
          ? "resume-owned-policy-verified" : "resume-owned-policy-unexpected");
      }`],
  ['this.rootThreadId = root.threadId;', 'this.rootThreadId = root.threadId;\n    traceCensus("observer-root-bound");'],
  ['const activity = await census.snapshot(signal);', `traceCensus("observer-snapshot-start");
    const activity = await census.snapshot(signal);
    traceCensus("observer-snapshot result=" + activity.main + "/" + activity.descendants);
    if (census !== this.census || signal.aborted) traceCensus(census !== this.census ? "observer-snapshot-replaced" : "observer-snapshot-expired");`],
  ['private clearCensus(): void {', 'private clearCensus(): void {\n    if (this.rootThreadId) traceCensus("bound-root-cleared");'],
], traceImport);
patch("codex-session-census.ts", [
  ['if (!this.connected || this.incompleteActivity) return unknown;',
    'if (!this.connected || this.incompleteActivity) { traceCensus(this.incompleteActivity ? "incomplete-child-event" : "census-disconnected"); return unknown; }'],
  ['const ids = await this.loadedThreads(signal);',
    'const ids = await this.loadedThreads(signal);\n      traceCensus("loaded=" + Math.min(ids.size, 16));'],
  ['(thread.parentThreadId !== null && !id(thread.parentThreadId))) throw new Error("Codex session thread is not owned");',
    `(thread.parentThreadId !== null && !id(thread.parentThreadId))) {
      if (!frame(thread)) traceCensus("thread-missing");
      else if (thread.id !== threadId) traceCensus("thread-id-mismatch");
      else if (thread.sessionId !== this.root.sessionId) traceCensus(thread.ephemeral === true && thread.parentThreadId === null
        ? "foreign-ephemeral-root" : thread.parentThreadId === null ? "foreign-root" : "foreign-child");
      else traceCensus("invalid-parent-id");
      throw new Error("Codex session thread is not owned");
    }`],
  ['const type = frame(thread.status) ? thread.status.type : undefined;',
    `const type = frame(thread.status) ? thread.status.type : undefined;
    const status = type === "idle" ? "idle" : type === "active" ? "active" : type === "notLoaded" ? "not-loaded" : "unknown";
    traceCensus((threadId === this.root.threadId ? "root-status=" : "child-status=") + status);`],
  ['if (signal.aborted || this.revision !== version || !main || main.parent !== null) return unknown;',
    'if (signal.aborted || this.revision !== version || !main || main.parent !== null) { traceCensus("root-roster-unconfirmed"); return unknown; }'],
  ['if (!parent || visited.has(cursor)) return unknown;',
    'if (!parent || visited.has(cursor)) { traceCensus("lineage-unconfirmed"); return unknown; }'],
  ['this.children.set(item.agentThreadId, state);',
    'traceCensus("activity-child-event=" + state);\n      this.children.set(item.agentThreadId, state);'],
  ['this.children.set(child, state);', 'traceCensus("collab-child-event=" + state);\n        this.children.set(child, state);'],
  ['} catch {\n      // Protocol and transport',
    '} catch {\n      traceCensus("census-rpc-or-identity-error");\n      // Protocol and transport'],
], traceImport);
patch("codex-native-peer.mjs", [
  ['if (binary || data.length > 1024 * 1024) {',
    'if (binary || data.length > 1024 * 1024) {\n    traceCensus("relay " + direction + (binary ? " binary" : " oversized"));'],
  ['} catch {\n    observer.disconnect();\n    return false;',
    '} catch {\n    traceCensus("relay " + direction + " rejected-frame");\n    observer.disconnect();\n    return false;'],
  ['.on("close", () => observer.disconnect());',
    '.on("close", () => { traceCensus("relay tui closed"); observer.disconnect(); });'],
  ['const id = Number(line);', `const id = Number(line);
    if (pending) traceCensus("probe-busy");`],
  ['const activity = await observer.snapshot(signal);', `traceCensus("probe-start");
      const activity = await observer.snapshot(signal);
      traceCensus("probe-finish " + activity.main + "/" + activity.descendants);`],
], traceImport);
patch("actor-runner.mjs", [
  ['let ownedRoot = await loadOwnedRoot(actorUid, sessionId, headSha);',
    'let ownedRoot = await loadOwnedRoot(actorUid, sessionId, headSha);\n  if (ownedRoot) console.error("Synthetic Session census resume-owned-storage-verified");'],
]);
patch("pty.mjs", [
  ['const waiter = waiters.get(receipt.id);',
    `if (peer && typeof receipt.fixtureCensus === "string" && /^[a-z0-9][a-z0-9 /:=-]{0,110}$/u.test(receipt.fixtureCensus)) {
        console.error("Synthetic Session census " + receipt.fixtureCensus);
        return;
      }
      const waiter = waiters.get(receipt.id);`],
  ['const snapshot = await command("read-activity", {}).catch(() => undefined);',
    `const snapshot = await command("read-activity", {}).catch(() => undefined);
      const kind = snapshot ? "pty-activity-receipt" : "pty-activity-missing";
      if (!fixtureActivityKinds.has(kind)) {
        fixtureActivityKinds.add(kind);
        console.error("Synthetic Session census " + kind);
      }`],
], 'const fixtureActivityKinds = new Set();\n');
