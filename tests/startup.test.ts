import { readdir, readFile } from "node:fs/promises";

import Fastify from "fastify";
import ts from "typescript";

import { describe, expect, it, vi } from "vitest";

import { registerServerDrain, startServer, withSlowWarning } from "../apps/server/src/startup.ts";

// The routines the reconcile steps call are replaced so each step's call can be
// observed; the step list itself is the production one (startup-steps.ts).
vi.mock("../apps/server/src/reconciliation.ts", () => ({
  reconcileInteractiveLoginContainers: vi.fn(async () => 0),
  reconcileTokenUsage: vi.fn(async () => 0),
  reconcileOpenMergeRequestLifecycles: vi.fn(async () => undefined),
  reconcileProcessTasks: vi.fn(async () => undefined),
  reconcileReportRetries: vi.fn(async () => undefined),
}));
vi.mock("../apps/server/src/credential-gate.ts", () => ({
  createCredentialScopeGateRunner: vi.fn(() => "scope-gate"),
  createCredentialAttributionResolver: vi.fn(() => "attribution-resolver"),
}));

const reconciliation = await import("../apps/server/src/reconciliation.ts");
const credentialGate = await import("../apps/server/src/credential-gate.ts");
const { buildReconcileSteps, workerCredentialHooks } = await import("../apps/server/src/startup-steps.ts");

describe("server startup orchestration", () => {
  it("stops new work before waiting on existing jobs and keeps their authenticated routes live", async () => {
    const app = Fastify();
    const events: string[] = [];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const accept = vi.fn(async () => ({ ok: true }));
    app.post("/gitlab/webhook", accept);
    app.post("/api/tasks/:taskId/rerun", accept);
    app.post("/api/tasks/:taskId/session/open", accept);
    app.get("/api/tasks/:taskId/session", accept);
    app.post("/api/tasks/:taskId/session/close", async () => ({ ok: true }));
    app.post("/api/tasks/:taskId/cancel", async () => ({ ok: true }));
    app.post("/internal/substrate/model/v1/responses", async () => ({ ok: true }));
    app.post("/api/v4/*", async (_request, reply) => reply.code(401).send());
    app.addHook("onClose", async () => { events.push("closed"); });
    const drain = registerServerDrain(app, {
      queue: { close: async () => { events.push("queue"); await pending; } },
      worker: { shutdown: async () => { events.push("worker"); await pending; } },
      stopBackground: () => { events.push("schedulers"); return []; },
    });
    expect((await app.inject({ method: "POST", url: "/gitlab/webhook" })).statusCode).toBe(200);
    const stopped = drain.close();
    try {
      expect(drain.isClosing()).toBe(true);
      expect(events).toEqual(["queue", "worker", "schedulers"]);
      for (const url of ["/gitlab/webhook", "/api/tasks/t/rerun?mode=review", "/api/tasks/t/session/open", "/api/tasks/t/session"]) {
        const response = await app.inject({ method: url.endsWith("/session") ? "GET" : "POST", url });
        expect(response.statusCode).toBe(503);
        expect(response.headers["retry-after"]).toBe("5");
      }
      expect(accept).toHaveBeenCalledOnce();
      for (const url of ["/api/tasks/t/session/close", "/api/tasks/t/cancel", "/internal/substrate/model/v1/responses"]) {
        expect((await app.inject({ method: "POST", url })).statusCode).toBe(200);
      }
      expect((await app.inject({ method: "POST", url: "/api/v4/projects" })).statusCode).toBe(401);
    } finally {
      finish();
      await stopped;
    }
    expect(events.at(-1)).toBe("closed");
  });

  it("reconciles open lifecycles before starting the queue and listener", async () => {
    const events: string[] = [];

    await startServer({
      reconcile: vi.fn(async () => {
        events.push("reconcile");
      }),
      startQueue: vi.fn(() => {
        events.push("queue");
      }),
      listen: vi.fn(async () => {
        events.push("listen");
      }),
      afterListen: () => { events.push("maintenance"); },
      onError: vi.fn(async () => {
        events.push("error");
      }),
    });

    expect(events).toEqual(["reconcile", "queue", "listen", "maintenance"]);
  });

  it.each(["reconcile", "listen"])("skips replay and cleanup when shutdown starts during %s", async phase => {
    let closing = false;
    const events: string[] = [];
    await startServer({
      isClosing: () => closing,
      reconcile: async () => { closing = phase === "reconcile"; },
      startQueue: () => { events.push("queue"); },
      listen: async () => { events.push("listen"); closing = true; },
      afterListen: () => { events.push("maintenance"); },
      onError: async error => { throw error; },
    });
    expect(events).toEqual(phase === "reconcile" ? [] : ["queue", "listen"]);
  });

  it("warns periodically while reconcile is still running, then stops", async () => {
    vi.useFakeTimers();
    try {
      let finish: (() => void) | undefined;
      const warnings: number[] = [];
      const run = startServer({
        reconcile: () => new Promise<void>((resolve) => { finish = resolve; }),
        startQueue: vi.fn(),
        listen: vi.fn(async () => undefined),
        onError: vi.fn(async () => undefined),
        onSlowReconcile: (elapsedMs) => warnings.push(elapsedMs),
        slowReconcileWarnMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(3500);
      expect(warnings).toEqual([1000, 2000, 3000]);
      finish?.();
      await run;
      await vi.advanceTimersByTimeAsync(5000);
      expect(warnings).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("warns periodically while any pre-listener step is still running", async () => {
    vi.useFakeTimers();
    try {
      let finish: ((value: string) => void) | undefined;
      const warnings: number[] = [];
      const run = withSlowWarning(
        () => new Promise<string>((resolve) => { finish = resolve; }),
        (elapsedMs) => warnings.push(elapsedMs),
        1000,
      );
      // The point of the periodic shape: warnings land *during* the slow step,
      // not after it. A post-hoc elapsed check stays silent for exactly the
      // window an operator is staring at a 502 with an empty container log.
      await vi.advanceTimersByTimeAsync(2500);
      expect(warnings).toEqual([1000, 2000]);
      finish?.("report");
      await expect(run).resolves.toBe("report");
      await vi.advanceTimersByTimeAsync(5000);
      expect(warnings).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startup reconcile steps (startup-steps.ts)", () => {
  function harness(options: { reapSubstrateActorRuns?: () => Promise<void> } = {}) {
    const storeCalls: string[] = [];
    // closeOpenSessions is the one store method a step calls itself; applyRetention
    // (the TaskStore retention entry) is here only to be proven untouched.
    const record = (name: string) => vi.fn(async () => {
      storeCalls.push(name);
      return [];
    });
    const store = { closeOpenSessions: record("closeOpenSessions"), applyRetention: record("applyRetention"), listUnfinishedTasks: vi.fn(async () => []) };
    const deps = {
      store,
      runner: { removeContainersByLabel: vi.fn(), ensurePersistentContainer: vi.fn() },
      config: { defaultAgent: "codex" },
      workspaceProvider: { configureLocalGitIdentity: vi.fn() },
      queue: { enqueue: vi.fn() },
      app: { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
      ...options,
      interruptProfileBackfills: vi.fn(async () => undefined),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const steps = buildReconcileSteps(deps as any);
    return { deps, store, storeCalls, steps };
  }

  async function runAll(steps: Array<[string, () => Promise<unknown>]>): Promise<void> {
    for (const [, run] of steps) await run();
  }

  it("reconciles Substrate Actor runs at boot when the runtime supplies cleanup", async () => {
    vi.clearAllMocks();
    const unavailable = new Error("Substrate API unavailable");
    const reapSubstrateActorRuns = vi.fn(async () => { throw unavailable; });
    const { deps, steps } = harness({ reapSubstrateActorRuns });

    await runAll(steps);

    expect(reapSubstrateActorRuns).toHaveBeenCalledTimes(1);
    expect(deps.app.log.warn).toHaveBeenCalledWith(unavailable, "Substrate Actor cleanup failed during startup");
    expect(reconciliation.reconcileProcessTasks).toHaveBeenCalledTimes(1);
    expect(reapSubstrateActorRuns.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(reconciliation.reconcileProcessTasks).mock.invocationCallOrder[0]!,
    );
  });

  it("runs every reconciliation routine in order, each against the shared store and queue", async () => {
    vi.clearAllMocks();
    const { deps, store, storeCalls, steps } = harness();
    expect(steps.map(([name]) => name)).toEqual([
      "closeOpenSessions",
      "reconcileInteractiveLoginContainers",
      "reconcileTokenUsage",
      "reconcileOpenMergeRequestLifecycles",
      "interruptProfileBackfills",
      "reconcileProcessTasks",
      "reconcileReportRetries",
    ]);

    await runAll(steps);

    expect(storeCalls).toEqual(["closeOpenSessions"]);
    expect(reconciliation.reconcileInteractiveLoginContainers).toHaveBeenCalledWith(expect.objectContaining({ runner: deps.runner }));
    expect(reconciliation.reconcileTokenUsage).toHaveBeenCalledWith(store);
    expect(reconciliation.reconcileOpenMergeRequestLifecycles).toHaveBeenCalledWith({
      store, runner: deps.runner, config: deps.config, workspaceProvider: deps.workspaceProvider, logger: deps.app.log,
    });
    expect(deps.interruptProfileBackfills).toHaveBeenCalledWith(store, expect.any(Date));
    expect(reconciliation.reconcileProcessTasks).toHaveBeenCalledWith({ store, queue: deps.queue });
    expect(reconciliation.reconcileReportRetries).toHaveBeenCalledWith({ store, queue: deps.queue });
    // Each routine ran exactly once, in the listed order.
    const order = [
      reconciliation.reconcileInteractiveLoginContainers,
      reconciliation.reconcileTokenUsage,
      reconciliation.reconcileOpenMergeRequestLifecycles,
      deps.interruptProfileBackfills,
      reconciliation.reconcileProcessTasks,
      reconciliation.reconcileReportRetries,
    ].map((fn) => {
      const calls = vi.mocked(fn).mock.invocationCallOrder;
      expect(calls).toHaveLength(1);
      return calls[0]!;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("does no stored-state retention inside reconcile", async () => {
    // Workspace deletion is unbounded disk work; blocking listen() on it kept
    // the test environment on 502 for the whole cleanup (2026-09-08).
    vi.clearAllMocks();
    const { storeCalls, steps } = harness();
    await runAll(steps);
    expect(storeCalls).not.toContain("applyRetention");
  });

  it("hands the worker exactly the two credential-scope hooks the factories build, without deciding anything itself", () => {
    // Half of P2-3's value is connecting P1-8's hook. Any mode decision belongs
    // inside the factories, so the wiring returns their results untouched.
    vi.clearAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const deps = { marker: "gate-deps" } as any;
    expect(workerCredentialHooks(deps)).toEqual({
      credentialScopeGate: "scope-gate",
      resolveCredentialAttribution: "attribution-resolver",
    });
    expect(credentialGate.createCredentialScopeGateRunner).toHaveBeenCalledWith(deps);
    expect(credentialGate.createCredentialAttributionResolver).toHaveBeenCalledWith(deps);
  });
});

// Text guard, docs/development/testing.md "只能读文本的守护", group 3.
describe("index.ts import graph", () => {
  // Still reads index.ts, but only its import declarations (parsed, not text
  // matching), so comments and renames inside the file cannot trip it.
  async function namedImports(): Promise<Map<string, string[]>> {
    const source = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const file = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const imports = new Map<string, string[]>();
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const bindings = statement.importClause?.namedBindings;
      const names = bindings && ts.isNamedImports(bindings) ? bindings.elements.map((element) => element.name.text) : [];
      imports.set(statement.moduleSpecifier.text, [...(imports.get(statement.moduleSpecifier.text) ?? []), ...names]);
    }
    return imports;
  }

  it("builds its reconcile steps and worker credential hooks from startup-steps.ts", async () => {
    // What the tests above exercise is what index.ts wires.
    expect((await namedImports()).get("./startup-steps.ts")).toEqual(expect.arrayContaining(["buildReconcileSteps", "workerCredentialHooks"]));
  });

  it("no longer imports the retired startup credential migration", async () => {
    // Re-running it on every boot recreated migrated-<agent> rows an operator
    // had deliberately deleted.
    expect([...(await namedImports()).keys()].filter((specifier) => /credential-migration/.test(specifier))).toEqual([]);
  });
});

/**
 * One credential resolver cache per process, asserted on syntax trees: a
 * second instance would let an invalidation (credential disabled, owner
 * swept) clear one copy while the launch gate or worker keeps serving the
 * stale one. Still reads index.ts — its five consumers are wired across the
 * whole top-level assembly, which tests cannot import. docs/design/debt-list.md
 * D-11 tracks rewriting this as a behaviour check once that assembly becomes
 * injectable (same batch as startAfterListen).
 */
// Text guard, docs/development/testing.md "只能读文本的守护", group 3.
describe("credential resolver cache (syntax tree, pending injectable assembly)", () => {
  const SOURCE_ROOT = new URL("../apps/server/src/", import.meta.url);

  async function sourceFiles(dir: URL, prefix = ""): Promise<string[]> {
    const files: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        files.push(...await sourceFiles(new URL(`${entry.name}/`, dir), `${prefix}${entry.name}/`));
      } else if (entry.name.endsWith(".ts")) {
        files.push(`${prefix}${entry.name}`);
      }
    }
    return files;
  }

  async function parse(relative: string, source?: string): Promise<ts.SourceFile> {
    const text = source ?? await readFile(new URL(relative, SOURCE_ROOT), "utf8");
    return ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  }

  function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
    visit(node);
    node.forEachChild((child) => walk(child, visit));
  }

  function isCacheFactoryCall(node: ts.Node): node is ts.CallExpression {
    return ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "createCredentialResolverCache";
  }

  it("is created exactly once, at index.ts top level", async () => {
    const calls: string[] = [];
    for (const relative of await sourceFiles(SOURCE_ROOT)) {
      // Only files that name the factory can call it; parsing the rest (300+)
      // would make this a standing slow test for no extra precision.
      const source = await readFile(new URL(relative, SOURCE_ROOT), "utf8");
      if (!source.includes("createCredentialResolverCache")) continue;
      walk(await parse(relative, source), (node) => {
        if (isCacheFactoryCall(node)) calls.push(relative);
      });
    }
    expect(calls).toEqual(["index.ts"]);

    const index = await parse("index.ts");
    const topLevel = index.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations
        .filter((declaration) => declaration.initializer && isCacheFactoryCall(declaration.initializer))
        .map(() => statement.declarationList.flags & ts.NodeFlags.Const));
    expect(topLevel).toEqual([ts.NodeFlags.Const]);
  });

  it("is the instance every index.ts consumer receives", async () => {
    const index = await parse("index.ts");
    let binding: string | undefined;
    const handedOver: string[] = [];
    walk(index, (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer && isCacheFactoryCall(node.initializer) && ts.isIdentifier(node.name)) {
        binding = node.name.text;
      }
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
        && ts.isIdentifier(node.name)
        && (node.name.text === "cache" || node.name.text === "credentialCache")) {
        const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
        handedOver.push(ts.isIdentifier(value) ? value.text : value.getText(index));
      }
    });
    expect(binding).toBeDefined();
    // Five hand-overs today: createTaskLaunchGate, credentialGateDeps (shared
    // by the worker and the sessions), the auto-fix decider's
    // resolveCredential, createServerApp's credentialCache and the credential
    // owner sweep.
    expect(handedOver.length).toBeGreaterThanOrEqual(5);
    expect(handedOver.filter((value) => value !== binding)).toEqual([]);
  });
});

/**
 * Retention and credential sweeps still start outside afterListen. D-11 tracks
 * replacing these remaining wiring checks with behavior tests.
 */
// Text guard, docs/development/testing.md "只能读文本的守护", group 3.
describe("post-listen start-up order (text contract, pending startAfterListen)", () => {
  it("starts stored-state retention only after the listener is up", async () => {
    const source = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const listenerUp = source.indexOf("sessions.startExpirySweep(");
    expect(listenerUp).toBeGreaterThan(source.indexOf("await startServer({"));
    expect(source).not.toContain("applyStoredStateRetention(");

    const sweepStart = source.indexOf("startStoredStateRetentionSweep({");
    expect(sweepStart).toBeGreaterThan(listenerUp);
    const sweepBlock = source.slice(sweepStart, source.indexOf("});", sweepStart));
    expect(sweepBlock).toContain("runImmediately: true");
  });

  it("registers the credential owner sweep after the listener, on the shared resolver cache", async () => {
    const source = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const body = source.slice(source.indexOf("const config = loadConfig()"));

    const listenerUp = body.indexOf("sessions.startExpirySweep(");
    const sweepStart = body.indexOf("startCredentialOwnerSweep({");
    expect(listenerUp).toBeGreaterThan(body.indexOf("await startServer({"));
    expect(sweepStart).toBeGreaterThan(listenerUp);
    const sweepArgs = body.slice(sweepStart, body.indexOf("});", sweepStart));
    expect(sweepArgs).toContain("cache: credentialResolverCache");
    // The enabled/mode short-circuit lives inside the factory, like the gate's.
    for (const forbidden of ["if ("]) {
      expect(sweepArgs).not.toContain(forbidden);
    }
  });
});

/**
 * The review view's writeback steps (its row, link and view task) and its hover pre-warm run only through the
 * review result input hooks handed to the worker (1.2 M8a). A worker built without them runs none of them, silently;
 * index.ts must hand them over, with the process's one set of ports. Syntax tree, like the cache checks above.
 */
it("hands the private question runtime to the queue Worker", async () => {
  const source = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
  const factory = source.slice(source.indexOf("const privateReviewQuestions = "), source.indexOf("const worker = "));
  expect(factory).toContain("db: prisma");
  expect(factory).toContain("gitlab: modulePorts.gitlab");
  const worker = source.slice(source.indexOf("const worker = "), source.indexOf("if (userAuth.enabled)", source.indexOf("const worker = ")));
  expect(worker).toContain("privateQuestions: privateReviewQuestions.worker");
  expect(source).toContain("privateReviewQuestions.questions.retention");
  const app = source.slice(source.indexOf("const app = await createServerApp({"));
  expect(factory).toContain("substrate: substrateRuntime?.privateQuestion");
  expect(app).toContain("privateReviewQuestions.worker ? { privateReviewQuestions:");
  expect(app).toContain("native: privateReviewQuestions.native");
  expect(app).toContain("privateReviewQuestions.register?.(app)");
  expect(app).toContain("questions: privateReviewQuestions.questions");
  expect(app).toContain("docker: privateReviewQuestions.docker");
});

describe("review result input hooks (syntax tree)", () => {
  it("are handed to the worker by index.ts, from the composition root, with the shared ports", async () => {
    const text = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const index = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let handedOver: ts.Expression | undefined;
    let declared: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createWorkerForQueue") {
        const [input] = node.arguments;
        if (input && ts.isObjectLiteralExpression(input)) {
          for (const property of input.properties) {
            if (ts.isShorthandPropertyAssignment(property) && property.name.text === "reviewLifecycle") handedOver = property.name;
            if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "reviewLifecycle") handedOver = property.initializer;
          }
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "reviewLifecycle" && node.initializer) declared = node.initializer;
      node.forEachChild(visit);
    };
    visit(index);
    expect(handedOver?.getText(index)).toBe("reviewLifecycle");
    expect(declared?.getText(index)).toContain("moduleReviewLifecycleHooks(");
    expect(declared?.getText(index)).toContain("ports: modulePorts");
  });
});

/**
 * consolidation-plan-2026-11「1.6 的 MR 拆分」C5b: the output filter's embedding material (the Copilot manager and the
 * key that decrypts a gateway's secret) goes to the model credential port through createModulePorts, and no longer to
 * the output filter service. A forgotten hand-over would leave the filter silently letting everything through.
 * Syntax tree, like the checks above; app.ts's own fallback assembly is checked the same way.
 */
describe("embedding material hand-over (syntax tree, 1.6 C5b)", () => {
  /** The text of argument `argument` (the first by default) of every call to `name` in `file`. */
  async function callTexts(file: string, name: string, argument = 0): Promise<string[]> {
    const text = await readFile(new URL(`../apps/server/src/${file}`, import.meta.url), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
        found.push(node.arguments[argument]?.getText(source) ?? "");
      }
      node.forEachChild(visit);
    };
    visit(source);
    return found;
  }

  it.each([
    ["index.ts", "copilot: copilotAuth", "encryptionKey: copilotEncryptionKey"],
  ])("%s gives the Copilot manager and the key to createModulePorts, not to the output filter", async (file, copilot, key) => {
    const ports = await callTexts(file, "createModulePorts");
    expect(ports).toHaveLength(1);
    expect(ports[0]).toContain(copilot);
    expect(ports[0]).toContain(key);
    const filters = await callTexts(file, "createModuleOutputFilter");
    expect(filters).toHaveLength(1);
    expect(filters[0]).not.toMatch(/copilot|encryptionKey/);
  });

  // app.ts's fallback assembly builds its ports in the composition root's registerCapabilityModules since
  // consolidation-plan-2026-11「阶段一零散退出项」S4; the same constraint, checked in its two halves.
  it("app.ts gives the Copilot manager and the key to registerCapabilityModules, not to the output filter", async () => {
    // registerCapabilityModules(fastify, deps): the dependencies are the second argument.
    const inputs = await callTexts("app.ts", "registerCapabilityModules", 1);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatch(/\bcopilotAuth\b/);
    expect(inputs[0]).toMatch(/\bcredentialEncryptionKey\b/);
    expect(await callTexts("app.ts", "createModulePorts")).toHaveLength(0);
    const filters = await callTexts("app.ts", "createModuleOutputFilter");
    expect(filters).toHaveLength(1);
    expect(filters[0]).not.toMatch(/copilot|encryptionKey/);
  });

  it("registerCapabilityModules gives the two from its input to createModulePorts", async () => {
    const file = "modules/index.ts";
    const text = await readFile(new URL(`../apps/server/src/${file}`, import.meta.url), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const assemblies = source.statements.filter((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "registerCapabilityModules");
    expect(assemblies).toHaveLength(1);
    const input = assemblies[0]!.parameters[1]?.name;
    const inputNames = input && ts.isObjectBindingPattern(input) ? input.elements.map((element) => element.name.getText(source)) : [];
    expect(inputNames).toEqual(expect.arrayContaining(["copilotAuth", "credentialEncryptionKey"]));
    const ports: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createModulePorts") {
        ports.push(node.arguments[0]?.getText(source) ?? "");
      }
      node.forEachChild(visit);
    };
    visit(assemblies[0]!);
    expect(ports).toHaveLength(1);
    expect(ports[0]).toContain("copilot: copilotAuth");
    expect(ports[0]).toContain("encryptionKey: credentialEncryptionKey");
    expect(await callTexts(file, "createModulePorts")).toHaveLength(1);
  });
});

/**
 * consolidation-plan-2026-11「1.6 的 MR 拆分」C4: index.ts builds one credential delivery (C3) and hands the same one to
 * createServerApp, whose proxy check and revocations go through it; the credential-disabled sweep revokes through it too.
 * A missing hand-over would leave app.ts building its own over a separate token service. Syntax tree, as above.
 */
describe("credential delivery hand-over (syntax tree, 1.6 C4)", () => {
  it("index.ts gives createServerApp and the worker the one credential delivery and revokes disabled credentials through it", async () => {
    const text = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const appInputs: string[] = [];
    const declared: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createServerApp") {
        appInputs.push(node.arguments[0]?.getText(source) ?? "");
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "credentialDelivery" && node.initializer) {
        declared.push(node.initializer.getText(source));
      }
      node.forEachChild(visit);
    };
    visit(source);
    expect(declared).toHaveLength(1);
    expect(declared[0]).toContain("createCopilotCredentialDelivery(");
    expect(appInputs).toHaveLength(1);
    expect(appInputs[0]).toMatch(/\bcredentialDelivery,/);
    // 1.6 C2: the worker gets the same one, for a business task's issuance and revocations.
    const workerInputs: string[] = [];
    const visitWorker = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createWorkerForQueue") {
        workerInputs.push(node.arguments[0]?.getText(source) ?? "");
      }
      node.forEachChild(visitWorker);
    };
    visitWorker(source);
    expect(workerInputs).toHaveLength(1);
    expect(workerInputs[0]).toMatch(/\bcredentialDelivery,/);
    // 1.6 C2b: the worker no longer takes the raw token service at all.
    expect(workerInputs[0]).not.toMatch(/\bproxyTaskTokens\b/);
    expect(text).toContain("await credentialDelivery.revoke({ credentialId })");
    expect(text).not.toContain("await proxyTaskTokens.revoke(");
  });
});
