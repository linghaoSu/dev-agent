import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";

const script = fileURLToPath(new URL("../scripts/ax-project-reference-template.mjs", import.meta.url));
const image = `ghcr.io/linghaosu/dev-agent-ax-runner@sha256:${"a".repeat(64)}`;

function render(imageRef = image, snapshotRoot = "s3://fixture/snapshots") {
  return JSON.parse(execFileSync(process.execPath, [script, "--atespace", "fixture", "--image", imageRef,
    "--snapshot-root", snapshotRoot, "--worker-label", "example.test/pool=reference"], { encoding: "utf8" }));
}

it("renders one read-only reference and separate persistent scratch for the two Guest roles", () => {
  const template = render();
  expect(template.workerSelector).toEqual({ matchLabels: { "example.test/pool": "reference" } });
  expect(template.volumes).toEqual(["reference", "preparer-state", "output"].map(name => ({ name, durableDir: {} })));
  expect(template.containers).toEqual([
    expect.objectContaining({ name: "preparer", image, args: ["--port", "18081"], volumeMounts: [
      { name: "reference", mountPath: "/mnt/ate-reference" }, { name: "preparer-state", mountPath: AX_WORKSPACE_ROOT },
    ] }),
    expect.objectContaining({ name: "reader", image, args: ["--port", "80"], volumeMounts: [
      { name: "reference", mountPath: "/mnt/ate-reference", readOnly: true }, { name: "output", mountPath: AX_WORKSPACE_ROOT },
    ] }),
  ]);
  expect(template.metadata.name).toMatch(/^project-ref-v1-[a-f0-9]{40}$/);
  expect(render(image, "s3://fixture/snapshots/").metadata.name).toBe(template.metadata.name);
  expect(render(image.replace(/a{64}$/, "b".repeat(64))).metadata.name).not.toBe(template.metadata.name);
  expect(() => render("ghcr.io/linghaosu/dev-agent-ax-runner:latest")).toThrow("--image");
});
