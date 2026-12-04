import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  CodexControlledBridgeClient, codexBridgeBindingHash, type CodexBridgeBinding,
} from "../packages/runner/src/codex-controlled-bridge.ts";

// Protocol-layer slice of the controlled bridge tests: the typed client only,
// with a synthetic transport. The cases that spawn the bridge process itself
// (docker/codex-controlled-bridge.mjs) arrive with that file.
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe("private Codex controlled bridge client", () => {
  it("typed client never retries unknown helper transport and validates receipts", async () => {
    const binding: CodexBridgeBinding = { taskId: "task", userId: 1, credentialId: "cred", provider: "provider", modelProvider: "native", model: "model", cwd: "/workspace", home: "/home" };
    let calls = 0;
    const c = new CodexControlledBridgeClient("/private/root", binding, async (invocation) => {
      calls++; expect(invocation.argv).toEqual(["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "client", "--root", "/private/root"]);
      throw new Error("synthetic lost helper ACK");
    });
    await expect(c.startTurn("once", "input")).rejects.toThrow("transport_unknown"); expect(calls).toBe(1);
    await expect(c.startTurn("bad op", "input")).rejects.toThrow("invalid_op_id"); expect(calls).toBe(1);
    await expect(c.startTurn("oversize", "\u0001".repeat(400 * 1024))).rejects.toThrow("command_limit"); expect(calls).toBe(1);
    expect(() => c.startTurn("utf8-oversize", "中".repeat(350 * 1024))).toThrow("invalid_text"); expect(calls).toBe(1);
    const bad = new CodexControlledBridgeClient("/private/root", binding, async () => JSON.stringify({ version: 1, bindingHash: codexBridgeBindingHash(binding), kind: "status", runtime: "LIVE", toolsQuiescent: true, capabilities: { watch: true, takeover: true } }));
    await expect(bad.status()).rejects.toThrow("invalid_response");
    for (const field of ["runtime", "operation-kind", "operation-state"]) {
      const invalid = new CodexControlledBridgeClient("/private/root", binding, async invocation => {
        const command = JSON.parse(invocation.stdin);
        if (field === "runtime") return JSON.stringify({version:1,bindingHash:codexBridgeBindingHash(binding),kind:"status",runtime:["LIVE"],toolsQuiescent:false,capabilities:{watch:true,takeover:false}});
        const operation = {opId:command.opId,kind:field === "operation-kind" ? [command.kind] : command.kind,
          state:field === "operation-state" ? ["ACKNOWLEDGED"] : "ACKNOWLEDGED",bodyHash:sha(JSON.stringify(command, (_, value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b))) : value))};
        return JSON.stringify({version:1,bindingHash:codexBridgeBindingHash(binding),kind:"operation",operation,toolsQuiescent:false});
      });
      if (field === "runtime") await expect(invalid.status()).rejects.toThrow("invalid_response");
      else await expect(invalid.initialize("init")).rejects.toThrow("invalid_response");
    }
  });
});
