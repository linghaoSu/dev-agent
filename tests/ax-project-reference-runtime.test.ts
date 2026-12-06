import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadAxProjectReferenceRuntime } from "../apps/server/src/runtime/ax/workspace/ax-project-reference-runtime.ts";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../packages/runner/src/ax/preparer-guest.ts", async original => ({ ...await original<object>(), withAxPreparerGuest: connect }));
vi.mock("node:fs/promises", async original => {
  const files = await original<typeof import("node:fs/promises")>();
  return { ...files, readFile: vi.fn(files.readFile) };
});

it("loads the binding from the stock Compose AX mount when the explicit mount is absent", async () => {
  const reads = vi.mocked(readFile);
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  const binding = {
    template: { name: "project-ref", uid: "11111111-1111-4111-8111-111111111111" },
    lockPath: "pnpm-lock.yaml",
    router: { address: "preparer.example.test:8444", caFile: "/run/secrets/ax/ca.pem",
      certFile: "/run/secrets/ax/client.pem", keyFile: "/run/secrets/ax/client.key" },
  };
  reads.mockClear();
  reads.mockRejectedValueOnce(missing).mockResolvedValueOnce(JSON.stringify(binding));
  const ax = { atespace: "fixture", image: `fixture/runner@sha256:${"a".repeat(64)}` };
  const runtime = await loadAxProjectReferenceRuntime(ax);
  expect(await runtime!.resolveProjectReference()).toMatchObject({ lockPath: binding.lockPath });
  expect(reads.mock.calls).toEqual([
    ["/run/dev-agent/ax-project-reference.json", "utf8"],
    ["/run/secrets/ax/ax-project-reference.json", "utf8"],
  ]);
});

it("loads a mounted template UID and uses its dedicated authenticated connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ax-reference-runtime-"));
  const path = join(directory, "binding.json");
  const ax = { atespace: "fixture", image: `fixture/runner@sha256:${"a".repeat(64)}` };
  const template = { name: "project-ref", uid: "11111111-1111-4111-8111-111111111111" };
  const router = { address: "preparer.example.test:8444", caFile: "/certs/ca.pem", certFile: "/certs/client.pem",
    keyFile: "/certs/client.key", authority: "preparer.example.test" };
  try {
    await expect(loadAxProjectReferenceRuntime(ax, path)).resolves.toBeUndefined();
    await writeFile(path, JSON.stringify({ template, router, lockPath: "pnpm-lock.yaml" }));
    const runtime = await loadAxProjectReferenceRuntime(ax, path);
    const plan = await runtime!.resolveProjectReference();
    expect(plan.template).toEqual({ ...template, atespace: ax.atespace });
    expect(plan.image).toBe(ax.image);
    expect(plan.preparerLaunch.args).toEqual(["--port", "18081"]);
    const actor = { name: "actor", atespace: ax.atespace };
    const operation = vi.fn(async () => undefined);
    await runtime!.withProjectPreparerGuest(actor, operation);
    expect(connect).toHaveBeenCalledWith(router, actor, operation);
    await writeFile(path, JSON.stringify({ template, router: { ...router, keyFile: "relative.key" }, lockPath: "pnpm-lock.yaml" }));
    await expect(loadAxProjectReferenceRuntime(ax, path)).rejects.toThrow("Invalid AX project reference runtime binding");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
