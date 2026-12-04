import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/ax-tool-cache-template.mjs", import.meta.url));
const repository = "ghcr.io/linghaosu/dev-agent-ax-runner";
const image = `${repository}@sha256:${"a".repeat(64)}`;

const validationWorker = {
  workerNamespace: "ate-system", workerPool: "dev-agent-ax-cache",
  sandboxClass: "gvisor", status: { state: "WORKER_STATE_ACTIVE" },
  labels: { "ci-agent.dev/cache-validation-pool": "dev-agent-ax-cache" },
};

function templateFor(runner = image, snapshotRoot = "s3://fixture/snapshots", workers: object[] = [validationWorker]) {
  return JSON.parse(execFileSync(process.execPath, [script, "--image", runner, "--snapshot-root", snapshotRoot, "--workers-json", "-"], {
    input: JSON.stringify({ workers }), encoding: "utf8",
  }));
}


describe("Dedicated synthetic AX tool cache template", () => {
  it("mounts only cache in the durable DATA set and cold-boots a static guest", () => {
    const template = templateFor();
    expect(template.metadata.atespace).toBe("dev-agent-cache");
    expect(template.workerSelector).toEqual({ matchLabels: { "ci-agent.dev/cache-validation-pool": "dev-agent-ax-cache" } });
    expect(template.volumes).toEqual([{ name: "cache", durableDir: {} }]);
    expect(template.snapshotsConfig).toEqual({
      storageLocation: "s3://fixture/snapshots/dev-agent-tool-cache/",
      onPause: "SNAPSHOT_CONTENT_SCOPE_DATA",
      onCommit: "SNAPSHOT_CONTENT_SCOPE_DATA",
      onResume: { fromData: "RESUME_SOURCE_COLD_BOOT" },
    });
    expect(template.containers).toHaveLength(1);
    const [guest] = template.containers;
    expect(guest.image).toBe(image);
    expect(guest.command).toEqual(["/usr/local/bin/ax-task-runner"]);
    expect(guest.volumeMounts).toEqual([{ name: "cache", mountPath: "/workspace/cache" }]);
    expect(guest.env).toEqual([{ name: "AX_TASK_YAML", value: expect.any(String) }]);
    expect(JSON.parse(guest.env[0].value)).toEqual({
      apiVersion: "ax.io/v1alpha1", kind: "Task",
      metadata: { atespace: "dev-agent-cache", name: "cache-tool" },
      spec: { debug: true },
    });
  });

  it("keeps the template identity stable across equivalent roots and changes it for new inputs", () => {
    const name = templateFor().metadata.name;
    expect(name).toMatch(/^tool-cache-v1-[a-f0-9]{40}$/);
    expect(templateFor(image, "s3://fixture/snapshots/").metadata.name).toBe(name);
    expect(templateFor(`${repository}@sha256:${"b".repeat(64)}`).metadata.name).not.toBe(name);
    expect(templateFor(image, "s3://fixture/other").metadata.name).not.toBe(name);
  });

  it("accepts the exact GHCR AX runner by digest", () => {
    const ghcr = `ghcr.io/linghaosu/dev-agent-ax-runner@sha256:${"c".repeat(64)}`;
    expect(templateFor(ghcr).containers[0].image).toBe(ghcr);
  });

  it.each([
    ["ghcr.io/linghaosu/dev-agent-ax-runner:latest", "s3://fixture/snapshots", "--image"],
    [`ghcr.io/linghaosu/dev-agent-runner@sha256:${"c".repeat(64)}`, "s3://fixture/snapshots", "--image"],
    [`${repository}:latest`, "s3://fixture/snapshots", "--image"],
    [image, "s3://fixture/../shared", "--snapshot-root"],
    [image, "https://fixture/snapshots", "--snapshot-root"],
  ])("rejects an unpinned image or invalid snapshot root (%s, %s)", (runner, root, flag) => {
    expect(() => templateFor(runner, root)).toThrow(flag);
  });

  it("fails before emitting a template when the validation worker is only named, draining, or opted in", () => {
    const noPoolLabel = { ...validationWorker, labels: {
      "ate.dev/worker-pool": "dev-agent-ax-cache", "ci-agent.dev/validation": "ax-runtime",
    } };
    const draining = { ...validationWorker, status: { state: "WORKER_STATE_DRAINING" } };
    const optIn = { ...validationWorker, labels: { ...validationWorker.labels, "ate.dev/worker-opt-in": "ordinary" } };
    expect(() => templateFor(image, "s3://fixture/snapshots", [noPoolLabel, draining, optIn])).toThrow("No active gVisor worker");
  });

  it("rejects a selector label copied to another pool", () => {
    const unrelated = { ...validationWorker, workerPool: "ordinary" };
    expect(() => templateFor(image, "s3://fixture/snapshots", [validationWorker, unrelated])).toThrow("outside the validation pool");
  });

  it("rejects missing or incomplete worker inventory", () => {
    const args = [script, "--image", image, "--snapshot-root", "s3://fixture/snapshots"];
    expect(() => execFileSync(process.execPath, args, { encoding: "utf8" })).toThrow("--workers-json is required");
    expect(() => execFileSync(process.execPath, [...args, "--workers-json", "-"], {
      input: JSON.stringify({ workers: [validationWorker], nextPageToken: "continue" }), encoding: "utf8",
    })).toThrow("complete ATE ListWorkers response");
  });
});
