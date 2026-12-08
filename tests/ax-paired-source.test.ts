import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { observePairedAxReviewTemplate } from "../apps/server/src/runtime/ax/session/paired-source.ts";
import { loadAxServiceDefinition, type AxTask } from "../packages/runner/src/ax/client.ts";
import type { Task } from "../packages/shared/src/types.ts";

it("accepts the real AX wire defaults of an unconfigured Workspace and rejects resource drift", async () => {
  const ref = { name: "ordinary-review", atespace: "ci-agent-validation" };
  const source = { runnerExecution: { execution: { task: ref } } } as unknown as Task;
  const image = `fixture.test/runner@sha256:${"a".repeat(64)}`;
  const template = { ...ref, name: "ordinary-template", uid: "10000000-0000-4000-8000-000000000001" };
  const wire = loadAxServiceDefinition().GetTask!;
  const native = wire.responseDeserialize(wire.responseSerialize({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
    spec: { image, command: ["sleep", "infinity"], debug: true } })) as AxTask;
  expect(native.spec.resources).toBeNull();
  const helper = Buffer.from("synthetic paired image helper");
  const digest = createHash("sha256").update(helper).digest("hex");
  const client = { getTask: vi.fn().mockResolvedValue(native), observeGeneratedWorkspaceTemplate: vi.fn().mockResolvedValue(template) };
  const guest = { async *readFile(_ref: unknown, path: string) {
    yield path.endsWith(".json") ? Buffer.from(JSON.stringify({ version: 1, backend: "ax", sessionAppServer: digest, sessionExecutorRelay: digest })) : helper;
  } };
  const input = { source, image, atespace: ref.atespace, client, guest, signal: AbortSignal.timeout(5_000) };
  await expect(observePairedAxReviewTemplate(input)).resolves.toEqual(template);
  await expect(observePairedAxReviewTemplate({ ...input, resources: { requests: { cpu: "2" } } })).resolves.toBeUndefined();
  expect(client.observeGeneratedWorkspaceTemplate).toHaveBeenCalledOnce();
});
