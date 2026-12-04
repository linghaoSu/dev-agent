// createServerApp hands the capability modules the ports it is given (1.2 M8-pre): production builds one set in
// index.ts and shares it with the worker, so app.ts must not quietly build a second one when ports are passed in.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultReviewViewHoverConfig, loadConfig } from "../apps/server/src/config.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("createServerApp with ports handed in", () => {
  it("gives the review view module exactly those ports (on-demand lookup's directory, image and leftover sweep)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "module-ports-app-"));
    roots.push(root);
    const config = loadConfig({});
    const hover = defaultReviewViewHoverConfig(root);
    config.reviewViewHover = { ...hover, enabled: true, root, lookup: { ...hover.lookup, enabled: true } };
    const fail = () => {
      throw new Error("not used by this test");
    };
    const ports: ModulePorts = {
      tasks: { create: vi.fn(fail), runnerRefusal: vi.fn(fail), enqueue: vi.fn(async () => undefined), cancelIfPending: vi.fn(fail), addLog: vi.fn(async () => undefined) },
      containers: {
        runOnce: vi.fn(fail),
        cancellable: vi.fn(fail),
        startSession: vi.fn(fail),
        sweepSessions: vi.fn(async () => undefined),
        runnerImage: vi.fn(() => "runner:handed-in"),
      },
      gitlab: { asBot: vi.fn(fail), asUser: vi.fn(fail), projectAccess: vi.fn(fail), mergeRequestLifecycle: vi.fn(fail) },
      modelCredentials: { resolveEmbeddingCredential: vi.fn(fail), embed: vi.fn(fail), listEmbeddingModels: vi.fn(fail) },
      settings: { effective: vi.fn(fail) },
      storage: { dataRoot: vi.fn((area: string) => path.join(root, area)) },
      log: vi.fn(),
    };
    const queue = {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: vi.fn(async () => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    } as TaskQueueAdapter;

    const app = await createEnforceServerApp({
      config,
      store: new InMemoryStore(),
      queue,
      runner: {} as unknown as DockerAgentRunner,
      modulePorts: ports,
    });
    try {
      expect(ports.storage.dataRoot).toHaveBeenCalledWith("ondemand");
      expect(ports.containers.runnerImage).toHaveBeenCalled();
      await vi.waitFor(() => expect(ports.containers.sweepSessions).toHaveBeenCalledTimes(1));
    } finally {
      await app.close();
    }
  });
});
