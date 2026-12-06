import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadAxProjectReferenceRuntime } from "../apps/server/src/runtime/ax/workspace/ax-project-reference-runtime.ts";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../packages/runner/src/ax/preparer-guest.ts", async original => ({ ...await original<object>(), withAxPreparerGuest: connect }));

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
