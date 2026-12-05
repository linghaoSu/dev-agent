import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { axHistoryArchiveKey, sealAxHistoryArchive, openAxHistoryArchive, type AxHistoryArchiveBinding } from "../apps/server/src/runtime/ax/session/history-archive.ts";
import { decrypt, encrypt } from "../apps/server/src/token-cipher.ts";

function fixture() {
  const key = randomBytes(32);
  const binding: AxHistoryArchiveBinding = { version: 1, taskId: "task", gitlabUserId: 7,
    credentialId: "credential", provider: "default", projectId: 1, issueIid: 2,
    mergeRequestIid: undefined, headSha: "b".repeat(40), generation: undefined,
    workspace: "/workspace/.ci-agent-runtime/repositories/repo.with-dots", sourceSessionId: "old-session",
    execution: { task: { name: "sandbox", atespace: "validation" }, executionId: "execution",
      requestHash: "c".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/.ci-agent/executions/execution" } };
  const secret = randomBytes(24).toString("hex");
  const history = { status: "resumed" as const, sessionId: "conversation", files: [{ path: ".codex/sessions/2026/10/02/rollout.jsonl",
    content: Buffer.from([
      { type: "session_meta", payload: { id: "conversation", cwd: binding.workspace, source: "cli", ci_agent: { stale: true } } },
      { type: "turn_context", payload: { cwd: binding.workspace } },
      { type: "event_msg", payload: { message: `remember ${secret}`, nested: [secret] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n") }] };
  const destination = { workspace: "/workspace/.ci-agent-runtime/repositories/new", sessionId: "new-session", secrets: [secret], key };
  return { binding, key, secret, history, destination };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
describe("AX Session history encrypted archive", () => {
  it("roundtrips optional undefined fields, encrypts the history and rebinds only the destination", () => {
    const f = fixture(); const before = JSON.stringify(f.history);
    const sealed = sealAxHistoryArchive(f.binding, f.history, f.key);
    expect(sealed.encryptedHistory).not.toContain(f.secret);
    const restored = openAxHistoryArchive(f.binding, sealed, f.destination);
    expect(restored.status).toBe("resumed");
    const rows = restored.files[0]!.content.toString().trim().split("\n").map(line => JSON.parse(line));
    expect(rows[0].payload).toMatchObject({ id: "conversation", cwd: f.destination.workspace,
      ciAgent: { taskId: "task", credentialId: "credential", gitlabUserId: 7, agentSessionId: "new-session", sessionId: "conversation" } });
    expect(rows[0].payload.ci_agent).toBeUndefined();
    expect(rows[1].payload.cwd).toBe(f.destination.workspace);
    expect(restored.files[0]!.content.toString()).not.toContain(f.secret);
    expect(JSON.stringify(f.history)).toBe(before);
    // JSONB omits undefined optional keys; ciphertext must work with that binding.
    expect(openAxHistoryArchive(JSON.parse(JSON.stringify(f.binding)), sealed, f.destination)).toEqual(restored);
  });

  it.each(["user", "credential", "provider", "task"])("separates the %s archive slot", kind => {
    const f = fixture(); const other = { ...f.binding };
    if (kind === "user") other.gitlabUserId++;
    if (kind === "credential") other.credentialId = "other";
    if (kind === "provider") other.provider = "custom";
    if (kind === "task") other.taskId = "other";
    expect(axHistoryArchiveKey(other)).not.toBe(axHistoryArchiveKey(f.binding));
    expect(() => openAxHistoryArchive(other, sealAxHistoryArchive(f.binding, f.history, f.key), f.destination)).toThrow("invalid");
  });

  it.each(["head", "source", "execution", "hash"])("authenticates the %s source binding", kind => {
    const f = fixture(); const other = structuredClone(f.binding);
    if (kind === "head") other.headSha = "d".repeat(40);
    if (kind === "source") other.sourceSessionId = "other-session";
    if (kind === "execution") other.execution.executionId = "other";
    if (kind === "hash") other.execution.requestHash = "e".repeat(64);
    expect(() => openAxHistoryArchive(other, sealAxHistoryArchive(f.binding, f.history, f.key), f.destination)).toThrow("invalid");
  });

  it("requires a configured key and rejects a wrong key or changed ciphertext", () => {
    const f = fixture();
    expect(() => sealAxHistoryArchive(f.binding, f.history, undefined)).toThrow("not configured");
    const sealed = sealAxHistoryArchive(f.binding, f.history, f.key);
    expect(() => openAxHistoryArchive(f.binding, sealed, { ...f.destination, key: randomBytes(32) })).toThrow("cannot be decrypted");
    expect(() => openAxHistoryArchive(f.binding, { ...sealed, encryptedHistory: sealed.encryptedHistory + "a" }, f.destination)).toThrow("cannot be decrypted");
  });

  it("rejects a modified digest independently of ciphertext authentication", () => {
    const f = fixture(); const sealed = sealAxHistoryArchive(f.binding, f.history, f.key);
    expect(() => openAxHistoryArchive(f.binding, { ...sealed, contentHash: "f".repeat(64) }, f.destination)).toThrow("invalid");
  });

  it.each(["path", "id", "cwd", "source", "json", "utf8", "size"])("refuses a malformed %s rollout before encryption", kind => {
    const f = fixture(); const file = f.history.files[0]!;
    if (kind === "path") file.path = ".codex/sessions/../auth.jsonl";
    else if (kind === "json") file.content = Buffer.from("{broken");
    else if (kind === "utf8") file.content = Buffer.concat([file.content, Buffer.from([255])]);
    else if (kind === "size") file.content = Buffer.alloc(8 * 1024 * 1024 + 1);
    else {
      const rows = file.content.toString().trim().split("\n").map(line => JSON.parse(line));
      rows[0].payload[kind] = kind === "source" ? "exec" : "other";
      file.content = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n"));
    }
    expect(() => sealAxHistoryArchive(f.binding, f.history, f.key)).toThrow("invalid");
  });

  it("refuses history whose nesting exceeds the restoration limit before persisting it", () => {
    const f = fixture(); let nested: unknown = "leaf";
    for (let i = 0; i < 70; i++) nested = { child: nested };
    f.history.files[0]!.content = Buffer.concat([f.history.files[0]!.content, Buffer.from(JSON.stringify({ type: "event_msg", payload: nested }) + "\n")]);
    expect(() => sealAxHistoryArchive(f.binding, f.history, f.key)).toThrow("invalid");
  });

  it("validates even authenticated envelope fields before reading its file", () => {
    const f = fixture(); const sealed = sealAxHistoryArchive(f.binding, f.history, f.key);
    const envelope = JSON.parse(decrypt(sealed.encryptedHistory!, f.key)); delete envelope.file.path;
    const text = JSON.stringify(envelope);
    expect(() => openAxHistoryArchive(f.binding, { ...sealed, encryptedHistory: encrypt(text, f.key), contentHash: sha(text) }, f.destination)).toThrow("invalid");
  });

  it.each([".", "..", "nested/repo"])("rejects an unsafe destination %s", suffix => {
    const f = fixture(); const sealed = sealAxHistoryArchive(f.binding, f.history, f.key);
    expect(() => openAxHistoryArchive(f.binding, sealed, { ...f.destination, workspace: `/workspace/.ci-agent-runtime/repositories/${suffix}` })).toThrow("invalid");
  });

  it("persists an explicit fresh outcome without a secret payload or key", () => {
    const f = fixture(); const history = { status: "fresh" as const, reason: "history_empty", files: [] as [] };
    const sealed = sealAxHistoryArchive(f.binding, history, undefined);
    expect(sealed).toEqual({ status: "fresh", reason: "history_empty", contentHash: null, encryptedHistory: null });
    expect(openAxHistoryArchive(f.binding, sealed, f.destination)).toEqual({ ...history, reason: "archive_history_empty" });
    expect(() => openAxHistoryArchive(f.binding, { ...sealed, encryptedHistory: "unexpected" }, f.destination)).toThrow("invalid");
  });
});
