import { createHash } from "node:crypto";
import path from "node:path";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { AuthCheckOptions, InteractiveLoginOptions, RunnerEvents } from "@ci-agent/runner";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { AxInteractiveProcess } from "@ci-agent/runner/src/ax/interactive.ts";
import { axNodeGypCacheInitialization, planAxExecution, uploadAxExecution, startAxExecution, startAxInteractiveExecution, recoverAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import { buildAuthCheckCommand, buildLiveAuthCheckCommand, buildModelCatalogCommand } from "@ci-agent/runner/src/auth.ts";
import type { AppConfig } from "./config.ts";
import type { AgentCredentialStore } from "./store.ts";
import { assertRunnerExecutionCheckpoint } from "./store.ts";
import { axNativeCredentialKey } from "./ax-credential-reservation.ts";
import { axCredentialPrivatePath, readAxPrivateSourceFile, readAxSocksProxyUrl } from "./ax-credential-files.ts";
import { credentialServerDir } from "./credential-dirs.ts";
import { credentialContainerDir } from "./runner-options.ts";
import { credentialFilesFor, credentialFingerprintForFiles } from "./credential-storage.ts";
import { writeSecretFile } from "./file-write-queue.ts";
import { clearCredentialVerification } from "./credential-verify.ts";
import { AX_WORKSPACE_ROOT, initializeAxWorkspaceExecution } from "./ax-workspace.ts";

type Binding = { kind: "native-login" | "native-probe"; resourceName: string };
export const AX_NATIVE_CREDENTIAL_AGENTS = ["opencode", "codex"] as const;
type NativeAgent = typeof AX_NATIVE_CREDENTIAL_AGENTS[number];
type Runtime = Binding & { agent: NativeAgent; checkpoint: RunnerExecutionCheckpoint; sourceDir: string; credentialId?: string; fingerprint: string };
// Older persisted login/probe records were exclusively opencode.
type StoredRuntime = Omit<Runtime, "agent"> & { agent?: NativeAgent };

function nativeAgent(agent: string): NativeAgent {
  if (agent !== "opencode" && agent !== "codex") throw new Error("AX native credentials currently support opencode and codex only");
  return agent;
}

/** A reservation is non-expiring: crashes and lost launch replies retain the exact
 * native identity for inspection. This adapter never replays an unknown launch. */
export class AxOpencodeLogin {
  constructor(private readonly deps: { db: PrismaClient; client: AxClient; guest: AxGuestClient;
    config: AppConfig; store: Pick<AgentCredentialStore, "getCredential" | "updateCredential"> }) {}

  async start(options: InteractiveLoginOptions) {
    const agent = nativeAgent(options.agent);
    const runtime = await this.prepare(options.containerName, "native-login", agent, options.command, true);
    const checkpoint = await this.launch(runtime, true);
    return new AxInteractiveProcess(this.deps.guest, checkpoint.execution.task, checkpoint.processId!, {
      followTimeoutMs: this.deps.config.interactiveLoginTimeoutMs ?? 600_000,
      onConfirmedExit: async receipt => {
        const saved = await this.current(options.containerName);
        await this.confirmExit(saved, receipt.exitCode);
      },
    });
  }

  async probe(options: AuthCheckOptions, events: RunnerEvents, kind: "auth" | "models") {
    const agent = nativeAgent(options.agent);
    const executable = options.executables?.[agent];
    // A live check may let Codex refresh the login; the private copy it writes
    // is synced back by confirmStopped's writeback, like an interactive login.
    const command = kind === "auth"
      ? (options.live ? buildLiveAuthCheckCommand(agent, executable) : undefined) ?? buildAuthCheckCommand(agent, executable)
      : buildModelCatalogCommand(agent, executable);
    if (!command) throw new Error(`${agent} has no model catalog command`);
    const runtime = await this.prepare(options.taskId, "native-probe", agent, command, false, options.abortSignal);
    const state = await this.launch(runtime, false, options.abortSignal);
    const result = await this.deps.guest.followProcess(state.execution.task, state.processId!, {
      timeoutMs: 60_000, signal: options.abortSignal,
      onOutput: (source, data) => { (source === "stdout" ? events.onStdout : events.onStderr)(data.toString("utf8")); },
    });
    await this.confirmExit(await this.current(options.taskId), result.process.exitCode);
    return result.process.exitCode;
  }

  /** Called by the manager's finally path. A stream close alone cannot release
   * occupancy. Failed stop, writeback or deletion leaves the persisted binding.
   * Explicitly abandoned logins may discard their private auth only after the
   * platform confirms deletion of their exact independent sandbox. */
  async confirmStopped(resourceName: string, options: { discardAuth?: boolean } = {}): Promise<void> {
    let saved = await this.current(resourceName);
    if (options.discardAuth === true) {
      if (saved.runtime.kind !== "native-login") throw new Error("AX native probes cannot discard auth");
      const execution = saved.runtime.checkpoint.execution;
      const identity = createHash("sha256").update(resourceName).digest("hex");
      if (saved.runtime.resourceName !== resourceName || saved.row.taskId !== `manual-login:${resourceName}` ||
          saved.runtime.checkpoint.backend !== "ax" || execution.executionId !== `auth-${identity}` ||
          execution.task.name !== `ci-agent-auth-${identity.slice(0, 32)}` || execution.task.atespace !== this.deps.config.ax!.atespace) {
        throw new Error("AX native login sandbox identity changed");
      }
      await this.deps.client.deleteTask(saved.runtime.checkpoint.execution.task);
      if (await this.deps.client.getTask(saved.runtime.checkpoint.execution.task)) throw new Error("AX native sandbox deletion is unconfirmed");
      await this.replace(saved, null);
      return;
    }
    if (saved.runtime.checkpoint.phase !== "exited") {
      const state = saved.runtime.checkpoint;
      if (state.phase === "prepared") {
        // The adapter records starting before the native bridge StartProcess;
        // a prepared runtime may only have started the directory initializer.
      } else {
        if (!state.processId) throw new Error("AX native launch is unconfirmed; refusing credential release");
        const receipt = await this.deps.guest.stopProcess(state.execution.task, state.processId);
        await this.confirmExit(saved, receipt.exitCode);
        saved = await this.current(resourceName);
      }
    }
    const runtime = saved.runtime;
    if (runtime.checkpoint.phase === "exited") await this.writeback(saved);
    await this.deps.client.deleteTask(runtime.checkpoint.execution.task);
    if (await this.deps.client.getTask(runtime.checkpoint.execution.task)) throw new Error("AX native sandbox deletion is unconfirmed");
    await this.replace(saved, runtime.kind === "native-probe" ? { kind: "native-probe", resourceName } : null);
  }

  private async prepare(resourceName: string, kind: Binding["kind"], agent: NativeAgent, command: string[], interactive: boolean, signal?: AbortSignal) {
    let planned: Awaited<ReturnType<AxOpencodeLogin["plan"]>>;
    try { planned = await this.plan(resourceName, kind, agent, command, interactive, signal); }
    catch (error) {
      // Only local reads happened: no checkpoint, sandbox or process exists, so
      // the caller may release the reservation without a remote stop proof.
      throw Object.assign(new Error(`AX native login preparation failed before launch: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }), { axLoginUnstarted: true });
    }
    const { row, runtime, upload, executionId } = planned;
    const saved = { row, runtime };
    await this.replace({ row, runtime: row.executionJson as unknown as Runtime }, runtime);
    const config = this.deps.config.ax!;
    try {
      const task = await this.deps.client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: upload.execution.task,
        spec: { image: config.image, command: ["sleep", "infinity"], debug: true, resources: config.resources } });
      if (task.status?.phase === "Suspended") await this.deps.client.resumeTask(upload.execution.task, { timeoutMs: config.timeoutMs, signal });
      await this.deps.client.waitForReady(upload.execution.task, { timeoutMs: config.timeoutMs, signal });
      await initializeAxWorkspaceExecution(this.deps.guest, upload.execution.task, executionId, signal);
      await uploadAxExecution(this.deps.guest, upload, signal);
    } catch (error) {
      // Preparation only starts the credential-free directory initializer;
      // the native CLI has not launched. Unknown initialization cannot upload
      // input, and the manager still requires confirmed sandbox deletion.
      throw Object.assign(new Error("AX native login sandbox preparation failed", { cause: error }), { axLoginPrepared: true });
    }
    return saved;
  }

  /** Local reads and planning only; nothing durable or remote happens here. */
  private async plan(resourceName: string, kind: Binding["kind"], agent: NativeAgent, command: string[], interactive: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const db = this.deps.db;
    const rows = await db.axCredentialReservation.findMany({ where: kind === "native-login"
      ? { taskId: `manual-login:${resourceName}`, attemptId: "manual" }
      : { attemptId: "manual", executionJson: { equals: { kind: "native-probe", resourceName } } } });
    if (rows.length !== 1) throw new Error("AX native login requires its unique manual credential reservation");
    const row = rows[0]!;
    if (kind === "native-login" && row.executionJson !== null) throw new Error("AX native login already has a saved execution");
    const credentials = await db.agentCredential.findMany({ where: { agent, disabledReason: null } });
    const credential = credentials.find(c => c.agent === agent && axNativeCredentialKey(agent, c.id) === row.key);
    if (!credential && row.key !== axNativeCredentialKey(agent)) throw new Error("AX native credential is unavailable");
    const sourceDir = credential ? credentialServerDir(this.deps.config, credential.storageDir ?? credential.id)
      : credentialContainerDir(agent, this.deps.config);
    if (!path.isAbsolute(sourceDir)) throw new Error("AX native login requires a server-readable credential directory");
    const authFile = credentialFilesFor(agent)[0]!;
    const auth = await readAxPrivateSourceFile(sourceDir, authFile);
    const files = new Map<string, Buffer>(); if (auth) files.set(authFile, auth);
    const name = `ci-agent-auth-${createHash("sha256").update(resourceName).digest("hex").slice(0, 32)}`;
    const executionId = `auth-${createHash("sha256").update(resourceName).digest("hex")}`;
    const executionRoot = `${AX_WORKSPACE_ROOT}/state`;
    const home = `${executionRoot}/.ci-agent/executions/${executionId}/private`;
    const privateFiles = auth ? [{ path: axCredentialPrivatePath(agent, authFile), content: auth }] : [];
    const env: Record<string, string> = { HOME: home, XDG_DATA_HOME: `${home}/.local/share`,
      XDG_CONFIG_HOME: `${home}/.config`,
      ...(agent === "codex" ? { CODEX_HOME: `${home}/.codex` } : { OPENCODE_CONFIG_DIR: `${home}/.config/opencode` }),
      CI_AGENT_RUNNER_AGENT: agent, TERM: "xterm-256color", COLUMNS: "120", LINES: "30" };
    // The upstream proxy URL may carry credentials. It travels as the
    // execution's own input file bound by hash (socksProxyFile /
    // socksProxySha256), never inside the request the command can read.
    let socksProxyUrl: string | undefined;
    try { socksProxyUrl = await readAxSocksProxyUrl(this.deps.config); }
    catch (error) { throw new Error("AX native login proxy file is unavailable", { cause: error }); }
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const initializePrivate = ["node", "/opt/ci-agent/ax-workspace.mjs", "initialize-private", home, agent].map(quote).join(" ");
    const nativeCommand = `${initializePrivate} && ${axNodeGypCacheInitialization(home)} && exec ${command.map(quote).join(" ")}`;
    // Guest pipes have no terminal dimensions. script otherwise creates a
    // zero-column PTY and opencode wraps every character onto its own line.
    const argv = interactive ? ["script", "--quiet", "--return", "--flush", "--echo", "never", "--command",
      `stty cols 120 rows 30; ${nativeCommand}`, "/dev/null"] : ["/bin/sh", "-c", nativeCommand];
    const upload = planAxExecution({ name, atespace: this.deps.config.ax!.atespace }, {
      executionId, workspace: executionRoot, cwd: "/workspace", command: argv, env, privateFiles,
      ...(socksProxyUrl !== undefined ? { socksProxyUrl } : {}),
      ...(interactive ? { stdinMode: "interactive" as const } : {}),
    });
    const checkpoint: RunnerExecutionCheckpoint = { backend: "ax", execution: upload.execution,
      phase: "prepared", revision: 0, offsets: { stdout: 0, stderr: 0 } };
    const runtime: Runtime = { kind, resourceName, agent, sourceDir, ...(credential ? { credentialId: credential.id } : {}),
      fingerprint: credentialFingerprintForFiles(agent, files), checkpoint };
    return { row, runtime, upload, executionId };
  }

  private async launch(saved: Awaited<ReturnType<AxOpencodeLogin["current"]>>, interactive: boolean, signal?: AbortSignal) {
    let current = await this.current(saved.runtime.resourceName);
    signal?.throwIfAborted();
    await this.advance(current, { phase: "starting" });
    current = await this.current(saved.runtime.resourceName);
    const timeout = interactive ? this.deps.config.interactiveLoginTimeoutMs ?? 600_000 : 60_000;
    const started = await (interactive ? startAxInteractiveExecution : startAxExecution)(this.deps.guest, current.runtime.checkpoint.execution, timeout, signal);
    await this.advance(current, { phase: "running", processId: started.processId });
    return (await this.current(saved.runtime.resourceName)).runtime.checkpoint;
  }

  private async confirmExit(saved: Awaited<ReturnType<AxOpencodeLogin["current"]>>, exitCode: number) {
    if (saved.runtime.checkpoint.phase === "exited") {
      if (saved.runtime.checkpoint.exitCode !== exitCode) throw new Error("AX native exit identity changed");
      return;
    }
    const result = await recoverAxExecution(this.deps.guest, saved.runtime.checkpoint.execution);
    if (!result || result.exitCode !== exitCode) throw new Error("AX native login has no matching durable exit receipt");
    await this.advance(saved, { phase: "exited", exitCode, offsets: result.offsets });
  }

  private async writeback(saved: Awaited<ReturnType<AxOpencodeLogin["current"]>>) {
    const runtime = saved.runtime;
    const agent = runtime.agent;
    const authFile = credentialFilesFor(agent)[0]!;
    let content: Buffer;
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of this.deps.guest.readFile(runtime.checkpoint.execution.task,
        `${runtime.checkpoint.execution.directory}/private/${axCredentialPrivatePath(agent, authFile)}`)) {
        size += chunk.length; if (size > 1024 * 1024) throw new Error("AX native auth file exceeds its size limit"); chunks.push(chunk);
      }
      content = Buffer.concat(chunks);
    } catch (error) { if (error && typeof error === "object" && "code" in error && error.code === 5) return; throw error; }
    let parsed; try { parsed = JSON.parse(content.toString("utf8")); } catch { throw new Error("AX native auth file is invalid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("AX native auth file is not an object");
    const current = await readAxPrivateSourceFile(runtime.sourceDir, authFile);
    const files = new Map<string, Buffer>(); if (current) files.set(authFile, current);
    const fingerprint = credentialFingerprintForFiles(agent, files);
    const updated = credentialFingerprintForFiles(agent, new Map([[authFile, content]]));
    if (fingerprint === updated) return;
    if (fingerprint !== runtime.fingerprint) throw new Error("AX native source changed during login; refusing overwrite");
    if (runtime.credentialId) {
      const row = await this.deps.store.getCredential(runtime.credentialId);
      if (!row || row.disabledReason !== undefined || row.agent !== agent ||
          credentialServerDir(this.deps.config, row.storageDir ?? row.id) !== runtime.sourceDir) throw new Error("AX native credential changed during login");
      await clearCredentialVerification(this.deps.store, row.id, { fingerprint: null });
    }
    await this.current(runtime.resourceName); // Recheck the durable reservation before filesystem effects.
    await writeSecretFile(path.join(runtime.sourceDir, authFile), content);
    if (runtime.credentialId) await clearCredentialVerification(this.deps.store, runtime.credentialId, { fingerprint: updated });
  }

  private async current(resourceName: string) {
    const rows = await this.deps.db.axCredentialReservation.findMany({ where: { attemptId: "manual",
      executionJson: { path: ["resourceName"], equals: resourceName } } });
    if (rows.length !== 1) throw new Error("AX native runtime reservation is unavailable");
    const row = rows[0]!; const stored = row.executionJson as unknown as StoredRuntime;
    if (!stored.checkpoint || !["native-login", "native-probe"].includes(stored.kind)) throw new Error("AX native runtime is unavailable");
    const agent = nativeAgent(stored.agent === undefined ? "opencode" : stored.agent);
    if (row.key !== axNativeCredentialKey(agent, stored.credentialId)) throw new Error("AX native runtime credential identity changed");
    const runtime = { ...stored, agent };
    return { row, runtime };
  }

  private async advance(saved: Awaited<ReturnType<AxOpencodeLogin["current"]>>, patch: Partial<RunnerExecutionCheckpoint>) {
    const checkpoint = { ...saved.runtime.checkpoint, ...patch, revision: saved.runtime.checkpoint.revision + 1 };
    assertRunnerExecutionCheckpoint(saved.runtime.checkpoint, checkpoint);
    await this.replace(saved, { ...saved.runtime, checkpoint });
  }

  private async replace(saved: Awaited<ReturnType<AxOpencodeLogin["current"]>>, value: Runtime | Binding | null) {
    const changed = await this.deps.db.axCredentialReservation.updateMany({ where: { key: saved.row.key, token: saved.row.token,
      taskId: saved.row.taskId, attemptId: "manual", executionJson: { equals: saved.row.executionJson ?? Prisma.DbNull } },
      data: { executionJson: value === null ? Prisma.DbNull : value as unknown as Prisma.InputJsonValue } });
    if (changed.count !== 1) throw new Error("AX native runtime ownership changed");
  }
}
