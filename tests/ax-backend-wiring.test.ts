import { readFile } from "node:fs/promises";

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { createWorkerPreparationDependencies, type WorkerAxRuntime } from "../apps/server/src/worker.ts";

/**
 * RUNNER_BACKEND=ax wiring (W1) must leave a Docker deployment untouched: the
 * AX module graph is never imported, the Worker receives no AX runtime, and
 * the AX-only timers, signal handlers and shutdown drain are not registered.
 */
const queue = { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never;

describe("Worker AX dependency injection", () => {
  it("adds no ax key at all when no AX runtime is supplied", () => {
    const dependencies = createWorkerPreparationDependencies({ queue });
    expect("ax" in dependencies).toBe(false);
  });

  it("carries the AX runtime through unchanged when one is supplied", () => {
    const ax = { atespace: "space", image: "runner@sha256:x", timeoutMs: 1000 } as unknown as WorkerAxRuntime;
    expect(createWorkerPreparationDependencies({ queue, ax }).ax).toBe(ax);
  });

  it("carries the rollout's AX runtime as axRollout, and adds no axRollout key without one (2.9 R4a)", () => {
    expect("axRollout" in createWorkerPreparationDependencies({ queue })).toBe(false);
    const axRollout = { atespace: "space", image: "runner@sha256:x", timeoutMs: 1000 } as unknown as WorkerAxRuntime;
    const dependencies = createWorkerPreparationDependencies({ queue, axRollout });
    expect(dependencies.axRollout).toBe(axRollout);
    expect("ax" in dependencies).toBe(false);
  });
});

describe("loadAxBackend (startup-steps.ts)", () => {
  it("loads the AX module only when AX is configured: RUNNER_BACKEND=ax, or the 2.9 rollout list under docker", async () => {
    vi.resetModules();
    const loaded = vi.fn();
    const createAxBackend = vi.fn(async () => ({ runner: "ax-runner" }));
    vi.doMock("../apps/server/src/runtime/ax/ax-backend.ts", () => {
      loaded();
      return { createAxBackend };
    });
    try {
      const { loadAxBackend } = await import("../apps/server/src/startup-steps.ts");
      const store = { marker: "store" } as never;
      const credentialDelivery = { marker: "credential-delivery" } as never;
      const userAuth = { marker: "user-auth" } as never;

      await expect(loadAxBackend({ runnerBackend: "docker" } as never, store, { credentialDelivery })).resolves.toBeUndefined();
      expect(loaded).not.toHaveBeenCalled();
      expect(createAxBackend).not.toHaveBeenCalled();

      // loadConfig sets `ax` exactly when RUNNER_BACKEND=ax or RUNNER_AX_PROJECTS is non-empty.
      const config = { runnerBackend: "ax", ax: { marker: "ax" } } as never;
      await expect(loadAxBackend(config, store, { credentialDelivery })).resolves.toEqual({ runner: "ax-runner" });
      expect(loaded).toHaveBeenCalledTimes(1);
      expect(createAxBackend).toHaveBeenCalledTimes(1);
      // 1.6 C3: the AX OAuth Sessions revoke through the delivery index.ts built; it must be forwarded.
      expect(createAxBackend).toHaveBeenCalledWith(config, store, { credentialDelivery });

      // 2.9 R1: the rollout list keeps docker as the main backend and loads AX all the same.
      const rollout = { runnerBackend: "docker", axProjects: ["123"], ax: { marker: "ax" } } as never;
      await expect(loadAxBackend(rollout, store, { credentialDelivery, userAuth })).resolves.toEqual({ runner: "ax-runner" });
      expect(createAxBackend).toHaveBeenLastCalledWith(rollout, store, { credentialDelivery, userAuth });
    } finally {
      vi.doUnmock("../apps/server/src/runtime/ax/ax-backend.ts");
      vi.resetModules();
    }
  });
});

/**
 * Syntax-tree checks on index.ts. They still read index.ts, but only its parsed
 * structure, so comments, formatting and reordering inside a branch do not trip
 * them. They stand in for behaviour checks until the AX lifecycle registration
 * is pulled out of index.ts (docs/design/debt-list.md D-11).
 */
async function parse(file: string): Promise<ts.SourceFile> {
  const source = await readFile(new URL(`../apps/server/src/${file}`, import.meta.url), "utf8");
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function callsMatching(file: ts.SourceFile, matches: (call: ts.CallExpression) => boolean): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && matches(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Inside `if (loadedAxBackend) { ... }`: the process-wide AX duties run whenever AX is loaded (main backend or the 2.9 rollout, 2.9 R3). */
function isInsideAxBranch(node: ts.Node): boolean {
  return Boolean(insideEnabledBranch(node, "loadedAxBackend"));
}

function insideEnabledBranch(node: ts.Node, guard: string): ts.IfStatement | undefined {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) && parent.thenStatement === child &&
      ts.isIdentifier(parent.expression) && parent.expression.text === guard) return parent;
  }
  return undefined;
}

const calleeText = (call: ts.CallExpression) => call.expression.getText();
const firstStringArgument = (call: ts.CallExpression) => {
  const first = call.arguments[0];
  return first && ts.isStringLiteral(first) ? first.text : undefined;
};

// Text guard: index.ts cannot be imported, so its syntax tree is read until the AX
// lifecycle registration becomes injectable (docs/development/testing.md "只能读文本的守护", group 3).
describe("server entry point AX wiring (index.ts syntax tree)", () => {
  it("has no static import of the AX backend in index.ts or startup-steps.ts", async () => {
    for (const name of ["index.ts", "startup-steps.ts"]) {
      const file = await parse(name);
      const staticImports = file.statements.filter((statement) =>
        ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === "./runtime/ax/ax-backend.ts");
      expect(staticImports, name).toEqual([]);
    }
  });

  it("enters the AX module graph through exactly one dynamic import, inside loadAxBackend, which index.ts calls once", async () => {
    const isAxDynamicImport = (call: ts.CallExpression) =>
      call.expression.kind === ts.SyntaxKind.ImportKeyword && firstStringArgument(call) === "./runtime/ax/ax-backend.ts";
    expect(callsMatching(await parse("index.ts"), isAxDynamicImport)).toHaveLength(0);
    expect(callsMatching(await parse("startup-steps.ts"), isAxDynamicImport)).toHaveLength(1);
    expect(callsMatching(await parse("index.ts"), (call) => calleeText(call) === "loadAxBackend")).toHaveLength(1);
  });

  it("reads axBackend as \"the main backend is AX\"; a rollout backend reaches the worker only as axRollout, the app only as its credential lock, and the SessionManager as its Session adapter (2.9 R1, R3, R4a, R5)", async () => {
    const file = await parse("index.ts");
    const declarations: ts.VariableDeclaration[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ["axBackend", "loadedAxBackend"].includes(node.name.getText())) declarations.push(node);
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(Object.fromEntries(declarations.map((declaration) => [declaration.name.getText(), declaration.initializer?.getText()]))).toEqual({
      loadedAxBackend: "await loadAxBackend(config, store, { credentialDelivery, userAuth })",
      axBackend: 'config.runnerBackend === "ax" ? loadedAxBackend : undefined',
    });
    // 2.9 R3: the loaded backend serves the process-wide AX duties (the 30s sweep, reconciliation, sandbox retirement,
    // the shutdown drain). 2.9 R4a: the worker takes it as `axRollout` only when the main backend is not AX, and the app takes
    // its database for the native credential lock and its controlled runtime for scoped CLI control. Other app services
    // still follow the main backend. 2.9 R5: the
    // SessionManager takes the Session adapter whenever AX is loaded and decides per task which Sessions run on it.
    const reads: ts.Identifier[] = [];
    const visitReads = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === "loadedAxBackend" && !ts.isVariableDeclaration(node.parent)) reads.push(node);
      ts.forEachChild(node, visitReads);
    };
    visitReads(file);
    expect(reads.length).toBeGreaterThan(1);
    const handedTo = (read: ts.Node): string | undefined => {
      for (let node: ts.Node | undefined = read.parent; node; node = node.parent) {
        if (ts.isCallExpression(node) && ["createWorkerForQueue", "createServerApp"].includes(calleeText(node))) return calleeText(node);
        if (ts.isNewExpression(node) && node.expression.getText() === "SessionManager") return "SessionManager";
      }
      return undefined;
    };
    const handed = reads.filter((read) => handedTo(read)).map((read) => {
      // A constructor argument: the expression read off the backend.
      if (handedTo(read) === "SessionManager") return ["SessionManager", read.parent.getText()];
      let node: ts.Node = read;
      // The member of the object literal handed to the call itself, not a nested one.
      while (!(ts.isObjectLiteralExpression(node.parent) && ts.isCallExpression(node.parent.parent))) node = node.parent;
      return [handedTo(read), node.getText()];
    });
    const cliControl = handed.filter(([target, value]) => target === "createServerApp" && value?.includes("{ cliControl:"));
    expect(cliControl).toHaveLength(3);
    const [controlHandoff] = [...new Set(cliControl.map(([, value]) => value))];
    expect(controlHandoff).toContain("loadedAxBackend?.worker.controlled");
    expect(controlHandoff).toContain("store: loadedAxBackend.worker.controlled.store");
    expect(controlHandoff).toContain("loadedAxBackend.worker.guest, axBackend ? undefined : config.axProjects ?? []");
    expect(handed.filter(read => !cliControl.includes(read))).toEqual([
      ["SessionManager", "loadedAxBackend?.sessions"],
      ["createWorkerForQueue", "...(axBackend || !loadedAxBackend ? {} : { axRollout: loadedAxBackend.worker })"],
      ["createWorkerForQueue", "...(axBackend || !loadedAxBackend ? {} : { axRollout: loadedAxBackend.worker })"],
      ["createServerApp", "axCredentialLockDb: loadedAxBackend?.worker.db"],
    ]);
    const [reconcile] = callsMatching(file, (call) => calleeText(call) === "buildReconcileSteps");
    expect(reconcile?.arguments[0]?.getText()).toContain("axPrimary: Boolean(axBackend), hasAxBackend: Boolean(loadedAxBackend)");
    // The AX status note drain is enabled before the backend loads, on the same condition loadAxBackend reads (config.ax).
    const [drain] = callsMatching(file, (call) => calleeText(call) === "enableAxStatusNoteDrain");
    const guard = drain?.parent?.parent;
    expect(guard && ts.isIfStatement(guard) ? guard.expression.getText() : undefined).toBe("config.ax");
  });

  it("hands one credential delivery to both the AX backend and the SessionManager (1.6 C3)", async () => {
    const file = await parse("index.ts");
    const built = callsMatching(file, (call) => calleeText(call) === "createCopilotCredentialDelivery");
    expect(built, "createCopilotCredentialDelivery").toHaveLength(1);
    const declaration = built[0]!.parent;
    expect(ts.isVariableDeclaration(declaration) && declaration.name.getText()).toBe("credentialDelivery");
    const [load] = callsMatching(file, (call) => calleeText(call) === "loadAxBackend");
    expect(load?.arguments[2]?.getText()).toBe("{ credentialDelivery, userAuth }");
    const sessionManagers: ts.NewExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && node.expression.getText() === "SessionManager") sessionManagers.push(node);
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(sessionManagers).toHaveLength(1);
    // SessionManager's seventh parameter is the credential delivery (session.ts constructor).
    expect(sessionManagers[0]!.arguments?.[6]?.getText()).toBe("credentialDelivery");
    // 2.9 R5: its eighth, the AX Session adapter, comes from the loaded backend (main backend or rollout), not axBackend.
    expect(sessionManagers[0]!.arguments?.[7]?.getText()).toBe("loadedAxBackend?.sessions");
  });

  it("tells the launch gate whether the console can open Sessions from the console login settings (2.9 R5)", async () => {
    const file = await parse("index.ts");
    const [support] = callsMatching(file, (call) => calleeText(call) === "createLaunchRunnerSupport");
    const deps = support?.arguments[0];
    const members = deps && ts.isObjectLiteralExpression(deps) ? deps.properties.map((member) => member.getText()) : [];
    expect(members).toContain("consoleSessions: () => gitlabUserAuthConfigured(config)");
  });

  it("registers AX and Substrate shutdown only when enabled, with mutually exclusive signal handlers", async () => {
    const file = await parse("index.ts");
    for (const [callee, event] of [["process.on", "SIGTERM"], ["process.on", "SIGINT"], ["app.addHook", "preClose"], ["app.addHook", "onClose"]] as const) {
      const calls = callsMatching(file, (call) => calleeText(call) === callee && firstStringArgument(call) === event);
      const dockerReplyClose = event === "onClose" ? calls.filter(call =>
        call.arguments[1]?.getText().includes("stopDockerLiveQuestionRecovery?.()")) : [];
      expect(dockerReplyClose).toHaveLength(event === "onClose" ? 1 : 0);
      for (const call of dockerReplyClose) expect(isInsideAxBranch(call)).toBe(false);
      const substrateCalls = calls.filter(call => insideEnabledBranch(call, "substrateRuntime"));
      expect(substrateCalls, `${callee}(${event}) in the Substrate branch`).toHaveLength(1);
      const axCalls = calls.filter(call => !dockerReplyClose.includes(call) && !substrateCalls.includes(call));
      expect(axCalls, `${callee}(${event})`).toHaveLength(1);
      expect(isInsideAxBranch(axCalls[0]!), `${callee}(${event}) inside if (loadedAxBackend)`).toBe(true);
      if (callee === "process.on") {
        const substrateBranch = insideEnabledBranch(substrateCalls[0]!, "substrateRuntime");
        expect(insideEnabledBranch(axCalls[0]!, "loadedAxBackend")?.elseStatement).toBe(substrateBranch);
      }
      if (event === "preClose") {
        const statement = substrateCalls[0]!.parent;
        const guarded = statement.parent.parent;
        expect(ts.isIfStatement(guarded) && guarded.expression.getText()).toBe("(substrateRuntime.dispatcher || substrateRuntime.dependencyGoScan) && !loadedAxBackend");
        expect(substrateCalls[0]!.arguments[1]?.getText()).toContain("await worker.shutdown()");
      }
    }
  });

  it("starts AX Session and sandbox sweeps only inside the AX branch", async () => {
    const file = await parse("index.ts");
    const checks: Array<[string, (call: ts.CallExpression) => boolean]> = [
      ["setInterval(tick)", (call) => calleeText(call) === "setInterval" && call.arguments[0]?.getText() === "tick"],
      ["loadedAxBackend.sessions.reconcile()", (call) => calleeText(call) === "loadedAxBackend.sessions.reconcile"],
      ["loadedAxBackend.suspendIdleSandboxes()", (call) => calleeText(call) === "loadedAxBackend.suspendIdleSandboxes"],
      ["loadedAxBackend.retireToolSandboxes()", (call) => calleeText(call) === "loadedAxBackend.retireToolSandboxes"],
    ];
    for (const [label, matches] of checks) {
      const calls = callsMatching(file, matches);
      expect(calls, label).toHaveLength(1);
      expect(isInsideAxBranch(calls[0]!), `${label} inside if (loadedAxBackend)`).toBe(true);
    }
  });
});
