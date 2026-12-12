import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { planControlledExecution } from "../apps/server/src/runtime/controlled-execution-plan.ts";

const task = { name: "controlled-docker", atespace: "docker" };
const input = {
  executionId: "docker-1", workspace: "/workspace", command: ["node", "/bridge", "daemon"], cwd: "/workspace/repo",
  env: { Z: "last", A: "first" },
  privateFiles: [{ path: "home/x", content: Buffer.from([255]), executable: true }, { path: "bridge/y", content: "ok" }],
};

describe("Docker controlled execution plan", () => {
  it("keeps the sealed version-1 bytes and recovery hash stable across fresh uploads", () => {
    const first = planControlledExecution(task, input);
    const second = planControlledExecution(task, { ...input, privateFiles: [...input.privateFiles].reverse(), env: { A: "first", Z: "last" } });
    const request = '{"version":1,"executionId":"docker-1","command":["node","/bridge","daemon"],"cwd":"/workspace/repo","env":{"A":"first","Z":"last"},"files":[{"path":"bridge/y","content":"b2s="},{"path":"home/x","content":"/w==","executable":true}]}';
    const requestHash = createHash("sha256").update(request).digest("hex");
    for (const upload of [first, second]) {
      expect(upload.request).toBe(request);
      expect(upload.execution).toMatchObject({ task, requestHash, directory: "/workspace/.ci-agent/executions/docker-1" });
      expect(upload.execution.requestPath).toMatch(/^\/workspace\/\.ci-agent\/executions\/docker-1\/inputs\/[a-f0-9-]{36}\/request\.json$/);
    }
    expect(first.execution.requestPath).not.toBe(second.execution.requestPath);
  });

  it("rejects invalid identity, private files, environment and command before provisioning", () => {
    expect(() => planControlledExecution({ ...task, name: "bad/name" }, input)).toThrow(/RFC 1123/);
    for (const change of [
      { executionId: "../other" }, { workspace: "relative" }, { cwd: "relative" }, { command: ["node", "\0"] },
      { env: { "NOT-VALID": "" } }, { privateFiles: [{ path: "home/../key", content: "" }] },
      { privateFiles: [...input.privateFiles, ...input.privateFiles] },
      { privateFiles: [{ path: "network/socks-proxy-url", content: "proxy" }] },
    ]) expect(() => planControlledExecution(task, { ...input, ...change })).toThrow();
  });
});
