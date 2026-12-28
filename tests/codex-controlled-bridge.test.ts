import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CodexControlledBridgeClient, CONTROLLED_SINGLE_THREAD_BRIDGE_HASH, codexBridgeBindingHash, codexControlledNativeCommand,
  type CodexBridgeBinding, type CodexBridgeLaunch, type CodexBridgeTransport, type CodexBridgeQuietFence, type CodexBridgeStatus,
} from "../packages/runner/src/codex-controlled-bridge.ts";
import { buildCodexCommand } from "../packages/runner/src/agents/codex.ts";
import { responseStream } from "./helpers/codex-responses-fixture.mjs";
import { codexControlledEnvironmentFile, createCodexControlledEnvironment } from "../docker/codex-controlled-environment.mjs";

const helper = fileURLToPath(new URL("../docker/codex-controlled-bridge.mjs", import.meta.url));
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const canonical=(value:unknown):string=>JSON.stringify(value,(_,item)=>item&&typeof item==="object"&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const fenceFrom=(status:CodexBridgeStatus,epoch=0):CodexBridgeQuietFence=>({journalCursor:status.journalOffset!,turnId:status.turnObservation!.turnId,
  turnEndReceiptHash:status.turnObservation!.turnEndReceiptHash!,epoch,threadId:status.threadId!,nativeBirthHash:sha(canonical(status.native!.birth))});
const roots = new Set<string>();
const live = new Set<Fixture>();
const waitFor = async <T>(read: () => T | Promise<T>, matches: (value: T) => boolean, timeout = 4000): Promise<T> => {
  const deadline = Date.now() + timeout;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    if (Date.now() >= deadline) throw new Error("owned fixture condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};
const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
function nativeBirth(pid: number): string {
  if (process.platform === "linux") {
    // The process name may change at exec; parse the offset from the same snapshot.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19]!;
  }
  // Parent changes when this fixture's daemon exits before its native child.
  // PID, process group and start time remain the cleanup identity.
  return execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid=,pgid=,lstart="], { encoding: "utf8" }).trim();
}

function invoke(root: string, stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, "client", "--root", root], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "", error = "";
    child.stdout!.on("data", (data) => { output += String(data); });
    child.stderr!.on("data", (data) => { error += String(data); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(output) : reject(new Error(error || "private helper failed")));
    child.stdin!.end(stdin);
  });
}

// Actual owned OS processes, but synthetic protocol and tools only. The sentinel
// intentionally keeps writing after turn/completed; it is not a quiescence test.
const fakeNative = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import readline from 'node:readline';
const root = path.dirname(new URL(import.meta.url).pathname);
const launch = JSON.parse(fs.readFileSync(path.join(root, 'launch.json')));
const scenario = JSON.parse(fs.readFileSync(path.join(root, 'scenario.json')));
const binding = launch.binding;
const count = value => fs.appendFileSync(path.join(root, 'native-counts.ndjson'), JSON.stringify(value)+'\\n', {mode:0o600});
const askpass = process.env.GIT_ASKPASS ? (prompt => execFileSync(process.env.GIT_ASKPASS,[prompt],{encoding:'utf8'})) : undefined;
count({kind:'spawn',pid:process.pid,args:process.argv.slice(2),hasBotToken:!!process.env.GITLAB_FE_PR_TOKEN,hasJobToken:!!process.env.CI_JOB_TOKEN,hasSynthetic:!!process.env.BRIDGE_TEST_SECRET,home:process.env.HOME,corepackHome:process.env.COREPACK_HOME,
  gitTerminalPrompt:process.env.GIT_TERMINAL_PROMPT,askpassUser:askpass?.("Username for 'https://gitlab.example'"),askpassPassword:askpass?.("Password for 'https://oauth2@gitlab.example'")});
const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
const thread = {id:'synthetic-thread',sessionId:'synthetic-session',model:binding.model,modelProvider:binding.modelProvider,cwd:binding.cwd,status:{type:'idle'},turns:[]};
let tool, lastTurn, deferredChild, rootReads = 0, turnCount = 0, childReadCount = 0;
const childId = scenario.childId ?? "synthetic-child", grandchildId = "synthetic-grandchild";
const grandchildEvent = (method, params) => send({method,params:{threadId:grandchildId,...params}});
const childTurn = () => ({id:"child-turn",rootTurnId:lastTurn.id});
const childEvent = (method, params) => send({method,params:{threadId:childId,...params}});
const childStatus = type => childEvent("thread/status/changed",{status:{type}});
const childItem = {id:"child-writer",type:"commandExecution",command:"synthetic-child-secret"};
const childResponse = (request) => {
  childReadCount++;
  if (scenario.childRpcInternalError) {
    send({id:request.id,error:{code:-32603,message:scenario.childRpcInternalError}});
    return;
  }
  if ((scenario.childRefusal === "empty-header" && childReadCount === 1) ||
      (scenario.childRefusal === "refresh-empty-header" && childReadCount === 2) ||
      ["always-empty-header","wrong-header-id","different-header-path"].includes(scenario.childRefusal)) {
    const id = scenario.childRefusal === "wrong-header-id" ? "019aa115-0abc-7111-8000-000000000002" : request.params.threadId;
    const file = "/fixture-private-value/sessions/2026/12/10/rollout-2026-12-10T13-15-17-"+id+".jsonl";
    const alternate = scenario.childRefusal === "different-header-path" ? "/different"+file : file;
    send({id:request.id,error:{code:-32603,message:"failed to read thread: thread-store internal error: failed to read session metadata "+file+": rollout at "+alternate+" is empty"}});
    return;
  }
  if (scenario.childRefusal === "always-unpublished" ||
      (scenario.childRefusal === "early-visibility" && childReadCount === 1) ||
      (scenario.childRefusal === "refresh-not-visible" && childReadCount === 2)) {
    send({id:request.id,error:{code:-32600,message:"thread not loaded: "+request.params.threadId}});
    return;
  }
  if (scenario.childRefusal === "missing") { send({id:request.id,error:{code:-32600,message:"missing"}}); return; }
  if (scenario.childRefusal === "timeout") return;
  const grandchild = request.params.threadId === grandchildId;
  const directParent = grandchild ? childId : scenario.childRefusal === "parent" ? "wrong-parent" : thread.id;
  send({id:request.id,result:{thread:{...thread,id:request.params.threadId,parentThreadId:directParent,
      sessionId:scenario.childRefusal==="session" ? "different-session" : thread.sessionId,
      source:{subAgent:{thread_spawn:{parent_thread_id:scenario.childRefusal === "source" ? "wrong-parent" : directParent,depth:grandchild ? 2 : 1}}},
      status:{type:"active",activeFlags:[]}}}});
};
const input = readline.createInterface({input:process.stdin});
input.on('line', line => {
  const value = JSON.parse(line); count({kind:'request',method:value.method,id:value.id});
  if (value.method === 'initialize') {send({id:value.id,result:{}});if(scenario.unsolicitedThread)send({method:'thread/started',params:{thread}});return;}
  if (value.method === 'initialized') return;
  if (value.method === 'thread/start') {
    count({kind:'thread-config',sandbox:value.params.sandbox,config:value.params.config});
    const actual = {...thread}; if (scenario.mismatch) actual[scenario.mismatch]='wrong';
    send({method:'thread/started',params:{thread:actual}});
    send({id:value.id,result:{thread:actual,model:actual.model,modelProvider:actual.modelProvider,cwd:actual.cwd}}); return;
  }
  if (value.method === 'thread/read') {
    if (value.params.threadId === grandchildId) { childResponse(value); return; }
    if (value.params.threadId === childId) {
      const deferRetry = ["early-visibility","empty-header"].includes(scenario.childRefusal) && childReadCount === 1;
      if ((scenario.deferChildRead || deferRetry) && !deferredChild && !rootReads) deferredChild = value;
      else childResponse(value);
      return;
    }
    if (scenario.ownedChild && lastTurn) {
      rootReads++;
      if (rootReads === 1 && deferredChild) childResponse(deferredChild);
      if (rootReads === 2) childEvent("turn/completed",{turn:{...childTurn(),status:"completed"}});
      if (rootReads === 3) {
        childEvent("item/completed",{turnId:"child-turn",item:childItem});
        childStatus("idle");
      }
      if (rootReads === 4) childEvent("turn/completed",{turn:{...childTurn(),status:"completed"}});
    }
    if(scenario.dropReadResponse && lastTurn) return;
    if (scenario.unsolicitedTurn) {send({method:'turn/started',params:{threadId:thread.id,turn:{id:'unrequested',status:'inProgress'}}}); return;}
    if (scenario.serverRequest) {send({id:900,method:'item/commandExecution/requestApproval',params:{threadId:thread.id}}); return;}
    if (scenario.badFrame) {process.stdout.write(scenario.badFrame==='large' ? 'x'.repeat(2200000)+'\\n' : '{bad\\n'); return;}
    send({id:value.id,result:{thread:scenario.echoInput && lastTurn ? {...thread,turns:[lastTurn]} : thread}});
    if(scenario.lateToolOnRead && lastTurn) send({method:'item/started',params:{threadId:thread.id,turnId:lastTurn.id,item:{id:'late-writer',type:'commandExecution',command:'synthetic-only'}}});
    return;
  }
  if (value.method === 'turn/start') {
    const turn = {id:'synthetic-turn-'+value.id,status:'inProgress'};
    if (scenario.echoInput) {
      count({kind:'turn-input',inputSha256:createHash('sha256').update(value.params.input[0].text).digest('hex'),inputBytes:Buffer.byteLength(value.params.input[0].text)});
      turn.items=[{id:'initial-user-message',type:'userMessage',content:value.params.input}]; lastTurn=turn;
    }
    lastTurn=turn;
    if(!scenario.noTool){
      tool = spawn(process.execPath, ['-e', 'const fs=require("fs");let n=0;setInterval(()=>fs.appendFileSync(process.argv[1],String(++n)+"\\\\n",{mode:0o600}),15)', path.join(root,'sentinel.ndjson')], {stdio:'ignore'});
      fs.writeFileSync(path.join(root,'sentinel-pid'),String(tool.pid),{mode:0o600});
    }
    send({method:'turn/started',params:{threadId:thread.id,turn}});
    if (scenario.echoInput) {
      send({method:'item/started',params:{threadId:thread.id,turnId:turn.id,item:turn.items[0]}});
      send({method:'item/completed',params:{threadId:thread.id,turnId:turn.id,item:turn.items[0]}});
    }
    if (scenario.ownedChild && !rootReads) {
      const item = {id:"child-spawn",type:"subAgentActivity",kind:"started",agentThreadId:childId};
      send({method:"item/started",params:{threadId:thread.id,turnId:turn.id,item}});
      childStatus("idle");
      childStatus("active");
      childEvent("turn/started",{turn:{...childTurn(),rootTurnId:scenario.childRefusal==="root-turn" ? "foreign-root" : turn.id,status:"inProgress"}});
      send({method:"item/completed",params:{threadId:thread.id,turnId:turn.id,item}});
      childEvent("item/started",{turnId:"child-turn",item:childItem});
      if (scenario.nested) {
        const activity = {id:"nested-spawn",type:"subAgentActivity",kind:"started",agentThreadId:grandchildId};
        childEvent("item/started",{turnId:"child-turn",item:activity});
        childEvent("item/completed",{turnId:"child-turn",item:activity});
        const nested = {id:"grandchild-turn",rootTurnId:turn.id};
        grandchildEvent("turn/started",{turn:{...nested,status:"inProgress"}});
        grandchildEvent("turn/completed",{turn:{...nested,status:"completed"}});
        grandchildEvent("thread/status/changed",{status:{type:"idle"}});
      }
      if (scenario.ambiguousDelivery) {
        const interaction = {id:"queued-message",type:"subAgentActivity",kind:"interacted",agentThreadId:childId};
        send({method:"item/started",params:{threadId:thread.id,turnId:turn.id,item:interaction}});
        send({method:"item/completed",params:{threadId:thread.id,turnId:turn.id,item:interaction}});
      }
      childEvent("thread/tokenUsage/updated",{turnId:"child-turn",tokenUsage:{total:{inputTokens:44444}}});
      send({method:"item/completed",params:{threadId:thread.id,turnId:turn.id,item:{id:"parent-result",type:"agentMessage",text:"synthetic-parent-result"}}});
      const hidden = {id:"nested-summary",type:"collabAgentToolCall",prompt:"synthetic-child-secret"};
      send({method:"turn/completed",params:{threadId:thread.id,turn:{...turn,status:"completed",items:[hidden]}}});
    }
    if (scenario.fastTurn) {
      send({method:'item/completed',params:{threadId:thread.id,turnId:turn.id,item:{id:'fast-message',type:'agentMessage',text:'synthetic fast result'}}});
      send({method:'turn/completed',params:{threadId:thread.id,turn:{id:turn.id,status:(scenario.finalStatuses?scenario.finalStatuses[turnCount++]:scenario.finalStatus)||'completed'}}});
    }
    if (!scenario.dropTurnResponse) send({id:value.id,result:{turn:scenario.turnMismatch ? {...turn,id:'different-turn'} : turn}}); return;
  }
  if (value.method === 'turn/interrupt') {
    send({id:value.id,result:{}});
    send({method:'turn/completed',params:{threadId:thread.id,turn:{id:value.params.turnId,status:'interrupted'}}}); return;
  }
});
input.on('close',()=>{count({kind:'eof'});
  if(scenario.lateToolOnEof && lastTurn) send({method:"item/started",params:{threadId:thread.id,turnId:lastTurn.id,
    item:{id:"late-eof-writer",type:"commandExecution",command:"synthetic-only"}}});
  if(scenario.ignoreEof){setInterval(()=>{},1000);return;}if(tool)tool.kill('SIGTERM');process.exit(scenario.exitCode||0);});
`;

interface Fixture {
  root: string;
  launch: CodexBridgeLaunch;
  client: CodexControlledBridgeClient;
  daemon?: ChildProcess;
  nativePid?: number;
  birth?: string;
  start: () => Promise<void>;
  stop: (crash?: boolean) => Promise<void>;
  counts: () => Array<Record<string, unknown>>;
}

function fixture(scenario: Record<string, unknown> = {}, executable?: string): Fixture {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ci-codex-bridge-"));
  fs.chmodSync(base, 0o700); roots.add(base);
  const root = scenario.executionLayout ? path.join(base, "execution/private/bridge") : base;
  if (root !== base) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const dir of ["home", "workspace"]) fs.mkdirSync(path.join(root, dir), { mode: 0o700 });
  fs.mkdirSync(path.join(root, "home/.codex"), { mode: 0o700 });
  const fake = path.join(root, "native.mjs");
  fs.writeFileSync(fake, fakeNative, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "scenario.json"), JSON.stringify(scenario), { mode: 0o600 });
  const binding: CodexBridgeBinding = { taskId: "synthetic-task", userId: 42, credentialId: "synthetic-credential", provider: "synthetic-provider",
    modelProvider: "private_no_model", model: "private-no-model", cwd: path.join(root, "workspace"), home: path.join(root, "home") };
  const actualExecutable = fs.realpathSync(executable ?? fake);
  const launch: CodexBridgeLaunch = { version: 1, binding, executable: actualExecutable, executableSha256: sha(fs.readFileSync(actualExecutable)), sandbox: "read-only" };
  if (typeof scenario.gitlabToken === "string") {
    const file = codexControlledEnvironmentFile(createCodexControlledEnvironment({ GITLAB_TOKEN: scenario.gitlabToken },
      { bindingHash: codexBridgeBindingHash(binding), home: binding.home }));
    fs.writeFileSync(path.join(root, "task-env.json"), file.content, { mode: 0o600 });
    launch.environment = { sha256: file.sha256 };
  }
  fs.writeFileSync(path.join(root, "launch.json"), JSON.stringify(launch), { mode: 0o600 });
  const transport: CodexBridgeTransport = (invocation) => invoke(root, invocation.stdin);
  const state: Fixture = { root, launch, client: new CodexControlledBridgeClient(root, binding, transport),
    counts: () => fs.existsSync(path.join(root, "native-counts.ndjson")) ? fs.readFileSync(path.join(root, "native-counts.ndjson"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [],
    start: async () => {
      const child = spawn(process.execPath, [helper, "daemon", "--root", root], { env: { ...process.env, BRIDGE_TEST_SECRET: "synthetic-marker", GITLAB_FE_PR_TOKEN: "synthetic-bot-marker", CI_JOB_TOKEN: "synthetic-job-marker" }, stdio: ["ignore", "pipe", "pipe"] });
      state.daemon = child; live.add(state);
      await new Promise<void>((resolve, reject) => {
        let output = "", error = "";
        child.stdout!.on("data", (data) => {
          output += String(data);
          if (output.includes("\n")) {
            const ready = JSON.parse(output); state.nativePid = ready.nativePid; state.birth = nativeBirth(ready.nativePid); resolve();
          }
        });
        child.stderr!.on("data", (data) => { error += String(data); });
        child.once("error", reject); child.once("close", () => reject(new Error(error || "bridge closed before ready")));
      });
    },
    stop: async (crash = false) => {
      const child = state.daemon;
      if (child && child.exitCode === null && child.signalCode === null) child.kill(crash ? "SIGKILL" : "SIGTERM");
      if (child && child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => child.once("close", () => resolve()));
      if (state.nativePid && running(state.nativePid)) {
        try { await waitFor(() => running(state.nativePid!), (value) => !value, 3000); }
        catch {
          // Finally only signals the exact process group created by this fixture.
          if (nativeBirth(state.nativePid) !== state.birth) throw new Error("owned native birth changed");
          process.kill(-state.nativePid, "SIGKILL");
          await waitFor(() => running(state.nativePid!), (value) => !value);
        }
      }
      live.delete(state);
    },
  };
  return state;
}

async function readyThread(f: Fixture): Promise<void> {
  await f.client.initialize("initialize");
  await waitFor(() => f.client.status(), (status) => status.initialized === true);
  await f.client.startThread("thread-start");
  await waitFor(() => f.client.status(), (status) => status.threadId === "synthetic-thread");
}

afterEach(async () => {
  for (const f of live) await f.stop();
  for (const root of roots) { fs.rmSync(root, { recursive: true, force: true }); roots.delete(root); }
});

describe("private Codex controlled bridge", () => {
  it("keeps the controlled-only subagent flags out of ordinary runner commands", () => {
    const ordinary = buildCodexCommand({ agent: "codex", workspace: "/workspace", mode: "nonInteractive" });
    expect(ordinary).not.toContain("multi_agent_v2");
    expect(ordinary).not.toContain("agents.enabled=false");
    expect(codexControlledNativeCommand("/codex", CONTROLLED_SINGLE_THREAD_BRIDGE_HASH))
      .toEqual(["/codex", "app-server", "--stdio", "--disable", "multi_agent", "--disable", "multi_agent_v2", "-c", "agents.enabled=false",
        "--disable", "plugins", "--disable", "remote_plugin", "--disable", "apps"]);
  });

  it.each([
    "489edc06ed4d6bb9e48049db6d05663b6343c6a687dcb2a6e19bdad1d5d928f7",
    "6e9ea395c10cf3cd3c5c198a5c5dedbe3f89cc5a6e85510e3fc72e4847e4becd",
  ])("checks a retained disabled runner against its own startup argv", bridgeHash => {
    expect(codexControlledNativeCommand("/codex", bridgeHash)).toEqual(codexControlledNativeCommand("/codex", CONTROLLED_SINGLE_THREAD_BRIDGE_HASH));
  });

  it("preserves the fixed task sandbox and reasoning preference in the original native thread", async () => {
    const f = fixture(); f.launch.sandbox = "danger-full-access"; f.launch.reasoningEffort = "high";
    fs.writeFileSync(path.join(f.root, "launch.json"), JSON.stringify(f.launch), { mode: 0o600 });
    await f.start(); await readyThread(f);
    expect(f.counts().find(row => row.kind === "thread-config")).toEqual({ kind: "thread-config", sandbox: "danger-full-access", config: { model_reasoning_effort: "high" } });
    expect(f.counts().filter(row => row.kind === "spawn")).toHaveLength(1);
  });
  it("gives the native the runner's GitLab askpass without writing the token to disk", async () => {
    const f = fixture({ gitlabToken: "synthetic-gitlab-token" }); await f.start(); await readyThread(f);
    expect(f.counts().find(row => row.kind === "spawn")).toMatchObject({ askpassUser: "oauth2", askpassPassword: "synthetic-gitlab-token", gitTerminalPrompt: "0" });
    for (const name of fs.readdirSync(path.join(f.root, "tmp"))) {
      expect(fs.readFileSync(path.join(f.root, "tmp", name), "utf8")).not.toContain("synthetic-gitlab-token");
    }
    const plain = fixture(); await plain.start(); await readyThread(plain);
    expect(plain.counts().find(row => row.kind === "spawn")).not.toHaveProperty("askpassUser");
  });
  it("shuts down the same native through one EOF and fsyncs actual EXIT0 before the final ACK", async () => {
    const f = fixture({ fastTurn: true, noTool: true }); await f.start(); await readyThread(f);
    await f.client.startTurn("initial", "synthetic completion");
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true);
    const fence = fenceFrom(status), result = await f.client.shutdown("normal-stop", fence);
    expect(result.state).toBe("DISPATCHING");
    await waitFor(() => f.daemon!.exitCode, value => value !== null);
    expect(f.daemon!.exitCode).toBe(0); expect(running(f.nativePid!)).toBe(false);
    const observed = await f.client.observe(fence.journalCursor), exit = observed.records.find(row => row.kind === "native-exit"), ack = observed.records.find(row => row.kind === "operation-receipt");
    expect(exit).toMatchObject({ code: 0, signal: null, pid: f.nativePid });
    expect(ack).toMatchObject({ opId: "normal-stop", bodyHash: result.bodyHash, state: "ACKNOWLEDGED", nativeExitHash: sha(canonical(exit)), turnId: fence.turnId, threadId: fence.threadId });
    expect(ack!.sequence).toBeGreaterThan(exit!.sequence);
    expect(f.counts().filter(row => row.kind === "request" && row.method === "turn/start")).toHaveLength(1);
    expect(f.counts().filter(row => row.kind === "spawn")).toHaveLength(1);
    await expect(f.client.shutdown("normal-stop", fence)).rejects.toMatchObject({ code: "transport_unknown" });
    expect((await f.client.observe(observed.nextOffset)).records).toEqual([]);
  });
  it.each(["interrupted", "failed"])("stops the original %s AUTO through one distinctly bound failure EOF and recovers its durable ACK", async outcome => {
    const f = fixture(outcome === "interrupted" ? { noTool: true } : { fastTurn: true, finalStatus: outcome, noTool: true });
    await f.start(); await readyThread(f); await f.client.startTurn("initial", "synthetic original AUTO");
    if (outcome === "interrupted") {
      const active = await waitFor(() => f.client.status(), status => Boolean(status.activeTurnId) && status.operations?.find(op => op.opId === "initial")?.state === "ACKNOWLEDGED");
      await f.client.interruptTurn("original-interrupt", active.activeTurnId!);
    }
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true && value.operations?.find(op => op.opId === "initial")?.state === "ACKNOWLEDGED");
    const fence = fenceFrom(status), failure = { reason: "writer_head_fenced_handoff" as const, hash: sha("synthetic-bound-original-failure") };
    const result = await f.client.shutdown("failure-stop", fence, failure); expect(result.state).toBe("DISPATCHING");
    await waitFor(() => f.daemon!.exitCode, code => code !== null);
    const observed = await f.client.observe(fence.journalCursor), intent = observed.records.find(row => row.kind === "operation-intent");
    const exit = observed.records.find(row => row.kind === "native-exit"), ack = observed.records.find(row => row.kind === "operation-receipt");
    expect(intent).toMatchObject({ method: "stdin/eof", command: { kind: "shutdown", failure, quietFence: fence } });
    expect(exit).toMatchObject({ code: 0, signal: null, pid: f.nativePid });
    expect(ack).toMatchObject({ state: "ACKNOWLEDGED", opId: "failure-stop", bodyHash: result.bodyHash, nativeExitHash: sha(canonical(exit)) });
    expect(ack!.sequence).toBeGreaterThan(exit!.sequence); expect(running(f.nativePid!)).toBe(false);
    const recovered = new CodexControlledBridgeClient(f.root, f.launch.binding, invocation => invoke(f.root, invocation.stdin));
    expect(await recovered.observe(fence.journalCursor)).toEqual(observed);
    await expect(recovered.shutdown("failure-stop", fence, failure)).rejects.toMatchObject({ code: "transport_unknown" });
    expect((await recovered.observe(observed.nextOffset)).records).toEqual([]);
    expect(f.counts().filter(row => row.kind === "eof")).toHaveLength(1);
    expect(f.counts().filter(row => row.kind === "spawn")).toHaveLength(1);
    expect(f.counts().filter(row => row.kind === "request" && row.method === "turn/start")).toHaveLength(1);
  });
  it.each(["completed", "quiet-fence", "binding", "unknown", "epoch", "bad-reason"])("does not send failure EOF for %s evidence", async fault => {
    const f = fixture({ fastTurn: true, finalStatus: fault === "completed" ? "completed" : "failed", noTool: true, ...(fault === "unknown" ? { serverRequest: true } : {}) });
    await f.start(); await readyThread(f); await f.client.startTurn("initial", "synthetic original AUTO");
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true && value.operations?.find(op => op.opId === "initial")?.state === "ACKNOWLEDGED");
    const fence = fenceFrom(status), failure = { reason: "writer_head_fenced_handoff" as const, hash: sha("synthetic-original-failure") };
    if (fault === "quiet-fence") fence.nativeBirthHash = sha("different-native");
    if (fault === "epoch") fence.epoch = 1;
    if (fault === "bad-reason") (failure as any).reason = "completed";
    let client = f.client;
    if (fault === "binding") client = new CodexControlledBridgeClient(f.root, { ...f.launch.binding, taskId: "other-task" }, invocation => invoke(f.root, invocation.stdin));
    if (fault === "unknown") { await client.readThread("unknown-probe"); await waitFor(() => client.status(), value => value.runtime === "UNKNOWN"); }
    if (["completed", "quiet-fence"].includes(fault)) expect(await client.shutdown("failure-stop", fence, failure)).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    else await expect(Promise.resolve().then(() => client.shutdown("failure-stop", fence, failure))).rejects.toBeDefined();
    // A real status or durable not-sent receipt synchronizes the negative check.
    const after = await f.client.status(); expect(after.native?.exit).toBeUndefined(); expect(running(f.nativePid!)).toBe(true);
    expect(f.counts().filter(row => row.kind === "eof")).toHaveLength(0);
    expect(f.counts().filter(row => row.kind === "request" && row.method === "turn/start")).toHaveLength(1);
  });
  it("preserves the normal completed-only shutdown gate after interrupted", async () => {
    const f = fixture({ fastTurn: true, finalStatus: "interrupted", noTool: true }); await f.start(); await readyThread(f);
    await f.client.startTurn("initial", "synthetic original AUTO");
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true);
    expect(await f.client.shutdown("normal-stop", fenceFrom(status))).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    expect((await f.client.status()).native?.exit).toBeUndefined(); expect(f.counts().filter(row => row.kind === "eof")).toHaveLength(0);
  });
  it("stops a failed single original AUTO through the normal completion EOF", async () => {
    const f = fixture({ fastTurn: true, finalStatus: "failed", noTool: true }); await f.start(); await readyThread(f);
    await f.client.startTurn("initial", "synthetic original AUTO");
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true
      && value.operations?.find(op => op.opId === "initial")?.state === "ACKNOWLEDGED");
    const fence = fenceFrom(status);
    expect(await f.client.shutdown("normal-stop", fence)).toMatchObject({ state: "DISPATCHING" });
    await waitFor(() => f.daemon!.exitCode, code => code !== null);
    const observed = await f.client.observe(fence.journalCursor);
    expect(observed.records.find(row => row.kind === "operation-receipt")).toMatchObject({ opId: "normal-stop", state: "ACKNOWLEDGED" });
    expect(running(f.nativePid!)).toBe(false); expect(f.counts().filter(row => row.kind === "eof")).toHaveLength(1);
  });
  it("stops a failed AUTO turn after a takeover and /return through the normal completion EOF", async () => {
    // !145 review: after takeover and /return there are several turn-starts, and
    // the returned AUTO turn failing (e.g. a rejected credential) left the stop
    // as quiet_fence_changed, keeping the native and its credential reserved.
    const f = fixture({ fastTurn: true, finalStatuses: ["completed", "completed", "failed"], noTool: true }); await f.start(); await readyThread(f);
    const ended = (opId: string) => waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true
      && value.operations?.find(op => op.opId === opId)?.state === "ACKNOWLEDGED");
    await f.client.startTurn("initial", "synthetic original AUTO");
    await f.client.startTurn("human", "synthetic human input", fenceFrom(await ended("initial"), 1));
    await f.client.startTurn("returned", "synthetic returned AUTO", fenceFrom(await ended("human"), 1));
    const fence = fenceFrom(await ended("returned"), 1);
    expect(await f.client.shutdown("normal-stop", fence)).toMatchObject({ state: "DISPATCHING" });
    await waitFor(() => f.daemon!.exitCode, code => code !== null);
    const observed = await f.client.observe(fence.journalCursor);
    expect(observed.records.find(row => row.kind === "operation-receipt" && row.opId === "normal-stop")).toMatchObject({ state: "ACKNOWLEDGED", turnId: fence.turnId });
    expect(running(f.nativePid!)).toBe(false); expect(f.counts().filter(row => row.kind === "eof")).toHaveLength(1);
    expect(f.counts().filter(row => row.kind === "request" && row.method === "turn/start")).toHaveLength(3);
  });
  it("retains a real failure EOF with nonzero native exit as UNKNOWN across independent clients", async () => {
    const f = fixture({ fastTurn: true, finalStatus: "failed", noTool: true, exitCode: 1 }); await f.start(); await readyThread(f);
    await f.client.startTurn("initial", "synthetic original AUTO");
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true
      && value.operations?.find(op => op.opId === "initial")?.state === "ACKNOWLEDGED");
    const fence = fenceFrom(status), failure = { reason: "writer_head_fenced_handoff" as const, hash: sha("synthetic-failure") };
    await f.client.shutdown("failure-stop", fence, failure); await waitFor(() => f.daemon!.exitCode, code => code !== null);
    const observed = await f.client.observe(fence.journalCursor);
    expect(observed.records.find(row => row.kind === "native-exit")).toMatchObject({ code: 1, signal: null });
    expect(observed.records.find(row => row.kind === "operation-receipt")).toMatchObject({ state: "UNKNOWN", code: "native_exit_unconfirmed" });
    const recovered = new CodexControlledBridgeClient(f.root, f.launch.binding, invocation => invoke(f.root, invocation.stdin));
    expect(await recovered.observe(fence.journalCursor)).toEqual(observed);
    await expect(recovered.shutdown("failure-stop", fence, failure)).rejects.toMatchObject({ code: "transport_unknown" });
    expect(f.counts().filter(row => row.kind === "eof")).toHaveLength(1);
    expect(f.counts().filter(row => row.kind === "request" && row.method === "turn/start")).toHaveLength(1);
  });
  it("keeps shutdown UNKNOWN when the daemon deadline expires while native is still alive", async () => {
    const f = fixture({ fastTurn: true, noTool: true, ignoreEof: true }); await f.start(); await readyThread(f);
    await f.client.startTurn("initial", "synthetic completion");
    const status = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true), fence = fenceFrom(status);
    await f.client.shutdown("normal-stop", fence);
    await waitFor(() => f.daemon!.exitCode, value => value !== null);
    expect(f.daemon!.exitCode).toBe(0); expect(running(f.nativePid!)).toBe(true);
    const observed = await f.client.observe(fence.journalCursor);
    expect(observed.records.some(row => row.kind === "native-exit")).toBe(false);
    expect(observed.records.find(row => row.kind === "operation-receipt")).toMatchObject({ state: "UNKNOWN", code: "native_exit_unconfirmed" });
    await expect(f.client.shutdown("normal-stop", fence)).rejects.toMatchObject({ code: "transport_unknown" });
    // Fixture cleanup signals only this synthetic process's saved birth/group.
  });
  it("reads only the fixed sealed execution result tuple without launching a native process", async () => {
    const f = fixture({ executionLayout: true }), directory = path.dirname(path.dirname(f.root));
    const requestHash = sha("synthetic-request"), result = JSON.stringify({ version: 1, executionId: "own-execution", requestHash, exitCode: 0 });
    expect(await f.client.readExecutionExit("own-execution", requestHash)).toBeUndefined();
    fs.writeFileSync(path.join(directory, "result.json"), result, { mode: 0o600 });
    fs.writeFileSync(path.join(directory, "stdout.log"), "opaque-private-output", { mode: 0o600 });
    fs.writeFileSync(path.join(directory, "stderr.log"), "", { mode: 0o600 });
    expect(await f.client.readExecutionExit("own-execution", requestHash)).toEqual({ executionId: "own-execution", requestHash, exitCode: 0,
      resultHash: sha(result), offsets: { stdout: Buffer.byteLength("opaque-private-output"), stderr: 0 } });
    await expect(f.client.readExecutionExit("another-execution", requestHash)).rejects.toMatchObject({ code: "transport_unknown" });
    fs.chmodSync(path.join(directory, "result.json"), 0o644);
    await expect(f.client.readExecutionExit("own-execution", requestHash)).rejects.toBeDefined();
    expect(f.counts()).toEqual([]);
  });
  it("keeps initial authorization unfenced and requires the exact prior quiet fence for every subsequent actual native start",async()=>{
    const f=fixture({fastTurn:true,noTool:true}); await f.start(); await readyThread(f);
    await f.client.startTurn("initial","synthetic first AUTO input");
    const ended=await waitFor(()=>f.client.status(),s=>s.operations?.find(op=>op.opId==="initial")?.state==="ACKNOWLEDGED"&&s.turnObservation?.turnEnded===true);
    const fence=fenceFrom(ended);
    const response=await f.client.startTurn("human","synthetic followup",fence); expect(response.state).toBe("DISPATCHING");
    const acknowledged=await waitFor(()=>f.client.status(),s=>s.operations?.find(op=>op.opId==="human")?.state==="ACKNOWLEDGED");
    expect(acknowledged.native).toEqual(ended.native); expect(acknowledged.threadId).toBe(ended.threadId);
    const journal=await f.client.observe(), receipt=journal.records.find(r=>r.kind==="operation-receipt"&&r.opId==="human");
    expect(receipt).toMatchObject({bodyHash:response.bodyHash,state:"ACKNOWLEDGED",turnId:expect.stringMatching(/^synthetic-turn-/)});
    expect(f.counts().filter(c=>c.method==="turn/start")).toHaveLength(2);
    expect(journal.records.find(r=>r.kind==="operation-intent"&&r.opId==="initial")!.command).not.toHaveProperty("quietFence");
    expect(journal.records.find(r=>r.kind==="operation-intent"&&r.opId==="human")!.command).toMatchObject({quietFence:fence});
  });

  it.each(["cursor","end","turn","thread","birth","missing"])("records %s fence drift without native RPC and retains UNKNOWN across new clients",async change=>{
    const f=fixture({fastTurn:true,noTool:true}); await f.start(); await readyThread(f); await f.client.startTurn("initial","input");
    const ended=await waitFor(()=>f.client.status(),s=>s.operations?.find(op=>op.opId==="initial")?.state==="ACKNOWLEDGED"&&s.turnObservation?.turnEnded===true);
    const fence=fenceFrom(ended);
    if(change==="cursor") fence.journalCursor=String(Number(fence.journalCursor)-1);
    if(change==="end") fence.turnEndReceiptHash=sha("wrong-end");
    if(change==="turn") fence.turnId="other-turn";
    if(change==="thread") fence.threadId="other-thread";
    if(change==="birth") fence.nativeBirthHash=sha("reused-pid");
    const supplied=change==="missing"?undefined:fence;
    expect(await f.client.startTurn("blocked","input",supplied)).toMatchObject({state:"UNKNOWN",code:"quiet_fence_changed"});
    const other=new CodexControlledBridgeClient(f.root,f.launch.binding,invocation=>invoke(f.root,invocation.stdin));
    expect(await other.startTurn("blocked","input",supplied)).toMatchObject({state:"UNKNOWN"});
    await expect(other.startTurn("blocked","changed input",supplied)).rejects.toThrow("op_id_body_mismatch");
    expect(f.counts().filter(c=>c.method==="turn/start")).toHaveLength(1);
    const journal=await other.observe();
    expect(journal.records.filter(r=>r.kind==="operation-dispatch"&&r.opId==="blocked")).toEqual([]);
    expect(journal.records.filter(r=>r.kind==="operation-receipt"&&r.opId==="blocked")).toMatchObject([{state:"UNKNOWN",nativeDispatch:"not-sent",code:"quiet_fence_changed"}]);
  });

  it("blocks an actual late tool event both at an old cursor and at its newly observed cursor",async()=>{
    const f=fixture({fastTurn:true,noTool:true,lateToolOnRead:true}); await f.start(); await readyThread(f); await f.client.startTurn("initial","input");
    const ended=await waitFor(()=>f.client.status(),s=>s.operations?.find(op=>op.opId==="initial")?.state==="ACKNOWLEDGED"&&s.turnObservation?.turnEnded===true), fence=fenceFrom(ended);
    await f.client.readThread("late-tool-trigger");
    const late=await waitFor(()=>f.client.status(),s=>s.turnObservation?.activeToolItems.includes("late-writer")===true);
    expect(await f.client.startTurn("old-quiet","input",fence)).toMatchObject({state:"UNKNOWN"});
    const current=await f.client.status();
    expect(await f.client.startTurn("fresh-cursor-still-writing","input",fenceFrom(current))).toMatchObject({state:"UNKNOWN"});
    expect(late.journalOffset).not.toBe(fence.journalCursor); expect(f.counts().filter(c=>c.method==="turn/start")).toHaveLength(1);
  });
  it("blocks a new native turn while another original native RPC has no ACK, even at the current cursor",async()=>{
    const f=fixture({fastTurn:true,noTool:true,dropReadResponse:true}); await f.start(); await readyThread(f); await f.client.startTurn("initial","input");
    await waitFor(()=>f.client.status(),s=>s.operations?.find(op=>op.opId==="initial")?.state==="ACKNOWLEDGED"&&s.turnObservation?.turnEnded===true);
    await f.client.readThread("unacknowledged-read"); await waitFor(()=>f.counts(),rows=>rows.some(row=>row.method==="thread/read"));
    const current=await f.client.status(); expect(current.turnObservation!.activeToolItems).toEqual([]);
    expect(await f.client.startTurn("pending-blocked","input",fenceFrom(current))).toMatchObject({state:"UNKNOWN",code:"quiet_fence_changed"});
    expect(f.counts().filter(c=>c.method==="turn/start")).toHaveLength(1);
  });
  it("journals the native start ACK before projecting a fast turn's items and end", async () => {
    const f = fixture({ fastTurn: true }); await f.start(); await readyThread(f);
    await f.client.startTurn("fast-turn", "synthetic input");
    await waitFor(() => f.client.status(), s => s.operations?.find(op => op.opId === "fast-turn")?.state === "ACKNOWLEDGED");
    const journal = await f.client.observe();
    const receiptIndex = journal.records.findIndex(r => r.kind === "operation-receipt" && r.opId === "fast-turn");
    const projectedItems = journal.records.map((r, i) => ({ r, i })).filter(({ r }) => r.kind === "controlled-notification");
    expect(receiptIndex).toBeGreaterThan(0);
    expect(journal.records[receiptIndex]).toMatchObject({ turnId: expect.stringMatching(/^synthetic-turn-/), threadId: "synthetic-thread" });
    expect(projectedItems).toHaveLength(3);
    expect(projectedItems.every(({ i }) => i > receiptIndex)).toBe(true);
    expect(journal.records.find(r => r.kind === "turn-ended")).toMatchObject({ threadId: "synthetic-thread", status: "completed", toolsQuiescent: false });
    expect((await f.client.status()).activeTurnId).toBeUndefined();
    expect(f.counts().filter(c => c.method === "turn/start")).toHaveLength(1);
  });

  it("records a late interrupt as already ended without sending native input or declaring a writing tool quiet", async () => {
    const f=fixture({fastTurn:true}); await f.start(); await readyThread(f);
    await f.client.startTurn("finishing-turn","synthetic input");
    const ended=await waitFor(()=>f.client.status(),s=>s.operations?.find(op=>op.opId==="finishing-turn")?.state==="ACKNOWLEDGED" && s.turnObservation?.turnEnded===true);
    const turnId=ended.turnObservation!.turnId;
    expect(await f.client.interruptTurn("late-interrupt",turnId)).toMatchObject({state:"ACKNOWLEDGED"});
    expect(await f.client.interruptTurn("late-interrupt",turnId)).toMatchObject({state:"ACKNOWLEDGED"});
    await expect(f.client.interruptTurn("wrong-ended-target","another-turn")).rejects.toThrow("turn_interrupt_not_allowed");
    const journal=await f.client.observe(), end=journal.records.find(r=>r.kind==="turn-ended");
    const canonical=(value:unknown):string=>JSON.stringify(value,(_,item)=>item&&typeof item==="object"&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))):item);
    const receipts=journal.records.filter(r=>r.kind==="operation-receipt"&&r.opId==="late-interrupt");
    expect(receipts).toHaveLength(1); expect(receipts[0]).toMatchObject({nativeDispatch:"not-needed",turnId,turnEndReceiptHash:sha(canonical(end)),toolsQuiescent:false});
    expect(journal.records.filter(r=>r.kind==="operation-dispatch"&&r.opId==="late-interrupt")).toEqual([]);
    expect(f.counts().filter(c=>c.method==="turn/interrupt")).toEqual([]);
    const sentinel=path.join(f.root,"sentinel.ndjson"), bytes=await waitFor(()=>fs.existsSync(sentinel)?fs.statSync(sentinel).size:0,n=>n>0);
    await waitFor(()=>fs.statSync(sentinel).size,n=>n>bytes);
    expect((await f.client.status()).toolsQuiescent).toBe(false);
  });

  it("keeps one native PID/thread across independent clients, fsynced replay and synthetic turn interruption", async () => {
    const f = fixture(); await f.start(); await readyThread(f);
    const before = await f.client.status();
    await f.client.readThread("read");
    await waitFor(() => f.client.status(), (s) => s.operations?.find((op) => op.opId === "read")?.state === "ACKNOWLEDGED");
    const first = await f.client.observe("0", 2);
    expect(first.records).toHaveLength(2); expect(first.hasMore).toBe(true);
    const rest = await f.client.observe(first.nextOffset);
    expect(rest.records[0]!.sequence).toBe(first.records.at(-1)!.sequence + 1);
    expect(new Set([...first.records, ...rest.records].map((record) => record.sequence)).size).toBe(first.records.length + rest.records.length);
    expect((await f.client.observe(rest.nextOffset)).records).toEqual([]);
    expect(await f.client.startTurn("turn", "synthetic input")).toMatchObject({ state: "DISPATCHING" });
    const active = await waitFor(() => f.client.status(), (s) => !!s.activeTurnId && s.operations?.find((op) => op.opId === "turn")?.state === "ACKNOWLEDGED");
    const sentinel = path.join(f.root, "sentinel.ndjson");
    const initialBytes = await waitFor(() => fs.existsSync(sentinel) ? fs.statSync(sentinel).size : 0, (n) => n > 0);
    await f.client.interruptTurn("interrupt", active.activeTurnId!);
    const ended = await waitFor(() => f.client.status(), (s) => !s.activeTurnId);
    expect(ended).toMatchObject({ runtime: "LIVE", threadId: before.threadId, native: before.native, toolsQuiescent: false, capabilities: { takeover: false } });
    // No connection stays open between these helper invocations; the tool still
    // has a positive write signal after the turn/completed notification.
    await waitFor(() => fs.statSync(sentinel).size, (n) => n > initialBytes);
    expect(nativeBirth(f.nativePid!)).toBe(f.birth);
    const counts = f.counts();
    expect(counts.filter((c) => c.kind === "spawn")).toHaveLength(1);
    expect(counts.filter((c) => c.method === "thread/start")).toHaveLength(1);
    expect(counts[0]).toMatchObject({ args: codexControlledNativeCommand(f.launch.executable, sha(fs.readFileSync(helper))).slice(1), hasBotToken: false, hasJobToken: false, hasSynthetic: false, home: f.launch.binding.home, corepackHome: "/opt/ci-agent/corepack" });
    for (const file of ["launch.json", "launch-intent.json", "events.ndjson"]) expect(fs.statSync(path.join(f.root, file)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(f.root, "control.sock")).mode & 0o777).toBe(0o600);
    const all = await f.client.observe();
    expect(all.records.find((record) => record.kind === "turn-ended")).toMatchObject({ status: "interrupted", toolsQuiescent: false });
    const toolPid = Number(fs.readFileSync(path.join(f.root, "sentinel-pid"), "utf8"));
    await f.stop(); await waitFor(() => running(toolPid), (value) => !value);
  });

  it("does not resend an unknown native ACK or relaunch after daemon death", async () => {
    const f = fixture({ dropTurnResponse: true }); await f.start(); await readyThread(f);
    await f.client.startTurn("unknown-turn", "synthetic input");
    await waitFor(() => f.client.status(), (s) => !!s.activeTurnId);
    expect(await f.client.startTurn("unknown-turn", "synthetic input")).toMatchObject({ state: "DISPATCHING" });
    await expect(f.client.startTurn("unknown-turn", "different input")).rejects.toThrow("op_id_body_mismatch");
    await expect(f.client.startTurn("another-turn", "input")).rejects.toThrow("turn_not_finished");
    expect(f.counts().filter((c) => c.method === "turn/start")).toHaveLength(1);
    await f.stop(true);
    await expect(f.start()).rejects.toThrow("existing_launch_unknown");
    expect(f.counts().filter((c) => c.kind === "spawn")).toHaveLength(1);
    expect(await f.client.status()).toMatchObject({ runtime: "UNKNOWN", code: "bridge_unavailable", toolsQuiescent: false });
    const replay = await f.client.observe();
    expect(replay.records.filter((r) => r.kind === "operation-intent" && r.opId === "unknown-turn")).toHaveLength(1);
    expect(replay.records.filter((r) => r.kind === "operation-dispatch" && r.opId === "unknown-turn")).toHaveLength(1);
    await expect(f.client.startTurn("unknown-turn", "synthetic input")).rejects.toThrow("transport_unknown");
  });

  it("returns a saved acknowledged operation and rejects repeated initialization or a second thread", async () => {
    const f = fixture(); await f.start(); await readyThread(f);
    expect(await f.client.startThread("thread-start")).toMatchObject({ state: "ACKNOWLEDGED" });
    await expect(f.client.initialize("second-initialize")).rejects.toThrow("initialize_already_attempted");
    await expect(f.client.startThread("second-thread")).rejects.toThrow("thread_start_already_attempted");
    await expect(f.client.readThread("thread-start")).rejects.toThrow("op_id_body_mismatch");
    expect(f.counts().filter((c) => c.method === "thread/start")).toHaveLength(1);
  });

  it.each(["model", "modelProvider", "cwd"])("refuses actual native thread %s mismatch", async (mismatch) => {
    const f = fixture({ mismatch }); await f.start();
    await f.client.initialize("init"); await waitFor(() => f.client.status(), (s) => s.initialized === true);
    await f.client.startThread("start");
    const status = await waitFor(() => f.client.status(), (s) => s.runtime === "UNKNOWN");
    expect(status.code).toBe("native_thread_binding_mismatch");
    expect(status.threadId).toBeUndefined();
    await expect(f.client.startThread("replacement")).rejects.toThrow("runtime_unknown");
    expect(f.counts().filter((c) => c.method === "thread/start")).toHaveLength(1);
  });

  it("records unsupported native approval requests without approving or exposing arbitrary RPC", async () => {
    const f = fixture({ serverRequest: true }); await f.start(); await readyThread(f);
    await f.client.readThread("read");
    const status = await waitFor(() => f.client.status(), (s) => s.runtime === "UNKNOWN");
    expect(status.code).toBe("unsupported_native_server_request");
    expect(status.operations?.find((op) => op.opId === "read")?.state).toBe("UNKNOWN");
    expect(f.counts().some((c) => c.id === 900)).toBe(false);
    await expect(invoke(f.root, JSON.stringify({ version: 1, bindingHash: codexBridgeBindingHash(f.launch.binding), kind: "native-rpc", method: "command/exec" }))).rejects.toThrow("operation_not_allowed");
  });

  it("rejects unsolicited thread/turn notifications and conflicting native turn receipts", async () => {
    const early = fixture({ unsolicitedThread: true }); await early.start(); await early.client.initialize("init");
    expect((await waitFor(() => early.client.status(), (s) => s.runtime === "UNKNOWN")).code).toBe("native_thread_binding_mismatch");
    await expect(early.client.startThread("start")).rejects.toThrow("runtime_unknown"); await early.stop();
    const unsolicited = fixture({ unsolicitedTurn: true }); await unsolicited.start(); await readyThread(unsolicited);
    await unsolicited.client.readThread("read");
    expect((await waitFor(() => unsolicited.client.status(), (s) => s.runtime === "UNKNOWN")).code).toBe("native_turn_not_requested"); await unsolicited.stop();
    const mismatch = fixture({ turnMismatch: true }); await mismatch.start(); await readyThread(mismatch); await mismatch.client.startTurn("turn", "input");
    expect((await waitFor(() => mismatch.client.status(), (s) => s.runtime === "UNKNOWN")).code).toBe("native_turn_identity_mismatch");
    await expect(mismatch.client.startTurn("retry", "input")).rejects.toThrow("runtime_unknown");
    expect(mismatch.counts().filter((c) => c.method === "turn/start")).toHaveLength(1);
  });

  it("binds a child before its parent tool completes and fences turns until its writer is drained", async () => {
    const f = fixture({ ownedChild: true, deferChildRead: true, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    const pending = await waitFor(() => f.client.status(), s => s.turnObservation?.turnEnded === true);
    expect(pending).toMatchObject({ runtime: "LIVE", turnObservation: { activeChildThreads: 1 } });
    expect((await f.client.observe()).records.some(row => row.kind === "native-child-bound")).toBe(false);
    expect(await f.client.startTurn("blocked-by-proof", "synthetic", fenceFrom(pending))).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    await f.client.readThread("release-proof");
    await waitFor(() => f.client.observe(), result => result.records.some(row => row.kind === "native-child-bound"));
    await f.client.readThread("release-end");
    const ending = await waitFor(() => f.client.status(), s => s.operations?.some(op => op.opId === "release-end" && op.state === "ACKNOWLEDGED") === true);
    expect(ending.turnObservation?.activeChildThreads).toBe(1);
    expect(await f.client.shutdown("blocked-by-writer", fenceFrom(ending))).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    await f.client.readThread("release-writer");
    const drained = await waitFor(() => f.client.status(), s => s.turnObservation?.activeChildThreads === 0);
    await f.client.readThread("late-replay");
    const replay = await waitFor(() => f.client.status(), s => s.operations?.some(op => op.opId === "late-replay" && op.state === "ACKNOWLEDGED") === true);
    expect(replay).toMatchObject({ runtime: "LIVE", turnObservation: { activeChildThreads: 0 } });
    const journal = await f.client.observe();
    expect(JSON.stringify(journal.records)).not.toMatch(/synthetic-child-secret|44444/);
    expect(journal.records.filter(row => row.kind === "turn-ended")).toHaveLength(1);
    expect(journal.records.filter(row => row.kind === "controlled-notification").map(row => JSON.stringify(row)))
      .toEqual(expect.arrayContaining([expect.stringContaining("synthetic-parent-result")]));
    expect(await f.client.startTurn("stale-after-replay", "synthetic", fenceFrom(drained))).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    await f.client.startTurn("admitted-after-drain", "synthetic", fenceFrom(await f.client.status()));
    expect(f.counts().filter(row => row.method === "turn/start").length).toBeLessThanOrEqual(2);
    await waitFor(() => f.client.status(), s => s.operations?.some(op => op.opId === "admitted-after-drain" && op.state === "ACKNOWLEDGED") === true);
  });

  const stockChildId = "019aa115-0abc-7111-8000-000000000001";
  it.each([
    ["early-visibility", { outcome: "not_visible", rpcCode: -32600 }],
    ["empty-header", { outcome: "rpc_error", rpcCode: -32603, readFailure: "rollout_header_empty" }],
  ] as const)("retries a fresh ownership read only for the exact native thread (%s)", async (childRefusal, diagnostic) => {
    const f = fixture({ ownedChild: true, childRefusal, childId: stockChildId, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    const pending = await waitFor(() => f.client.status(), s => s.turnObservation?.turnEnded === true);
    expect(pending).toMatchObject({ runtime: "LIVE", turnObservation: { activeChildThreads: 1 } });
    await waitFor(() => f.counts().filter(row => row.method === "thread/read"), reads => reads.length === 2);
    const unproven = await f.client.observe();
    expect(unproven.records).toContainEqual(
      expect.objectContaining({ kind: "native-child-read-diagnostic", purpose: "ownership", attempt: 1, retry: true, ...diagnostic }));
    expect(JSON.stringify(unproven.records)).not.toContain("fixture-private-value");
    expect(unproven.records.some(row => row.kind === "native-child-bound")).toBe(false);
    expect(await f.client.startTurn("held-while-unproven", "synthetic", fenceFrom(await f.client.status())))
      .toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    expect(await f.client.shutdown("cannot-stop-an-unproven-child", { ...fenceFrom(await f.client.status()), terminalOnly: true }))
      .toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    await f.client.readThread("release-child-ownership");
    const bound = await waitFor(() => f.client.observe(), result => result.records.some(row => row.kind === "native-child-bound"));
    expect(bound.records).toContainEqual(
      expect.objectContaining({ kind: "native-child-bound", threadId: stockChildId, parentThreadId: "synthetic-thread" }));
    expect(bound.records.filter(row => row.kind === "turn-ended")).toHaveLength(1);
    expect(f.counts().filter(row => row.method === "thread/read")).toHaveLength(3);
    for (const id of ["release-child-turn", "release-child-writer"]) {
      await f.client.readThread(id);
      await waitFor(() => f.client.status(), s => s.operations?.some(op => op.opId === id && op.state === "ACKNOWLEDGED") === true);
    }
    const drained = await waitFor(() => f.client.status(), s => s.turnObservation?.activeChildThreads === 0);
    await f.client.startTurn("admitted-after-drain", "synthetic", fenceFrom(drained));
    await waitFor(() => f.client.status(), s => s.operations?.some(op => op.opId === "admitted-after-drain" && op.state === "ACKNOWLEDGED") === true);
    expect(f.counts().filter(row => row.method === "turn/start")).toHaveLength(2);
  });

  it.each(["always-unpublished", "always-empty-header"])("fails closed after exhausting the fresh ownership retries (%s)", async (childRefusal) => {
    const f = fixture({ ownedChild: true, childRefusal, childId: stockChildId, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    expect(await waitFor(() => f.client.status(), s => s.runtime === "UNKNOWN", 14_000))
      .toMatchObject({ code: "native_child_read_unconfirmed", toolsQuiescent: false });
    const observed = await f.client.observe();
    expect(observed.records.filter(row => row.kind === "native-child-read-diagnostic").map(row => [row.attempt, row.retry]))
      .toEqual([[1, true], [2, true], [3, true], [4, false]]);
    expect(observed.records.some(row => row.kind === "native-child-bound")).toBe(false);
    expect(f.counts().filter(row => row.method === "thread/read")).toHaveLength(4);
    await expect(f.client.startTurn("held-after-retry-budget", "synthetic")).rejects.toThrow("runtime_unknown");
  }, 20_000);

  it.each([
    ["refresh-not-visible", { outcome: "not_visible", rpcCode: -32600 }],
    ["refresh-empty-header", { outcome: "rpc_error", rpcCode: -32603, readFailure: "rollout_header_empty" }],
  ] as const)("fails closed when a confirmed child cannot be refreshed (%s)", async (childRefusal, diagnostic) => {
    const f = fixture({ ownedChild: true, ambiguousDelivery: true, childRefusal, childId: stockChildId, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    expect(await waitFor(() => f.client.status(), s => s.runtime === "UNKNOWN"))
      .toMatchObject({ code: "native_child_read_unconfirmed", toolsQuiescent: false });
    const observed = await f.client.observe();
    expect(observed.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "native-child-bound", threadId: stockChildId }),
      expect.objectContaining({ kind: "native-child-read-diagnostic", purpose: "refresh", attempt: 1, retry: false, ...diagnostic }),
    ]));
    expect(f.counts().filter(row => row.method === "thread/read")).toHaveLength(2);
  });

  it.each(["wrong-header-id", "different-header-path"])("fails closed for empty header errors that do not identify the exact child (%s)", async (childRefusal) => {
    const f = fixture({ ownedChild: true, childRefusal, childId: stockChildId, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    expect(await waitFor(() => f.client.status(), s => s.runtime === "UNKNOWN"))
      .toMatchObject({ code: "native_child_read_unconfirmed", toolsQuiescent: false });
    const observed = await f.client.observe();
    expect(observed.records).toContainEqual(expect.objectContaining({
      kind: "native-child-read-diagnostic", purpose: "ownership", attempt: 1, rpcCode: -32603, readFailure: "rollout_header_empty", retry: false,
    }));
    expect(observed.records.some(row => row.kind === "native-child-bound")).toBe(false);
    expect(f.counts().filter(row => row.method === "thread/read")).toHaveLength(1);
  });

  it.each([
    ["failed to read pending thread metadata: fixture-private-value", "pending_metadata"],
    ["failed to read thread: thread-store internal error: failed to read thread metadata for fixture-private-value: I/O", "stored_metadata_query"],
    ["failed to read thread: thread-store internal error: failed to read session metadata /fixture-private-value: rollout at /fixture-private-value is empty", "rollout_header_empty"],
    ["failed to read thread: thread-store internal error: failed to read session metadata /fixture-private-value: Permission denied (os error 13)", "rollout_header_permission_denied"],
    ["fixture-private-value", "other"],
  ])("classifies stock internal child read failures without retaining messages or retrying (%#)", async (childRpcInternalError, readFailure) => {
    const f = fixture({ ownedChild: true, childRpcInternalError, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    expect(await waitFor(() => f.client.status(), s => s.runtime === "UNKNOWN"))
      .toMatchObject({ code: "native_child_read_unconfirmed", toolsQuiescent: false });
    const observed = await f.client.observe();
    expect(observed.records).toContainEqual(expect.objectContaining({
      kind: "native-child-read-diagnostic", purpose: "ownership", attempt: 1, outcome: "rpc_error", rpcCode: -32603, readFailure,
    }));
    expect(JSON.stringify(observed.records)).not.toContain("fixture-private-value");
    expect(f.counts().filter(row => row.method === "thread/read")).toHaveLength(1);
  });

  it("drains native stdout before accepting the stop receipt", async () => {
    const f = fixture({ fastTurn: true, lateToolOnEof: true, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    const completed = await waitFor(() => f.client.status(), s => s.turnObservation?.turnEnded === true);
    expect(await f.client.shutdown("stop-before-late-frame", fenceFrom(completed))).toMatchObject({ state: "DISPATCHING" });
    const stopped = await waitFor(() => f.client.observe(), result => result.records
      .some(row => row.kind === "operation-receipt" && row.opId === "stop-before-late-frame"));
    const last = stopped.records.find(row => row.kind === "operation-receipt" && row.opId === "stop-before-late-frame");
    expect(last).toMatchObject({ state: "UNKNOWN", code: "native_exit_unconfirmed" });
    const late = stopped.records.find(row => row.kind === "controlled-notification" && JSON.stringify(row).includes("late-eof-writer"));
    expect(late?.sequence).toBeLessThan(last!.sequence);
  });

  it("keeps an unconfirmed delivery out of handoff and requires EOF proof for terminal stop", async () => {
    const f = fixture({ ownedChild: true, ambiguousDelivery: true, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    const stillWorking = await waitFor(() => f.client.status(), s => s.turnObservation?.turnEnded === true);
    expect(stillWorking.turnObservation?.terminalStopReady).toBeUndefined();
    expect(await f.client.shutdown("cannot-stop-a-writer", { ...fenceFrom(stillWorking), terminalOnly: true }))
      .toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    for (const id of ["confirm-ownership", "child-ended", "writer-drained"]) {
      await f.client.readThread(id);
      await waitFor(() => f.client.status(), s => s.operations?.some(op => op.opId === id && op.state === "ACKNOWLEDGED") === true);
    }
    const ended = await f.client.status();
    expect(ended).toMatchObject({ runtime: "LIVE", turnObservation: { turnEnded: true, activeChildThreads: 1, terminalStopReady: true } });
    expect(await f.client.startTurn("unsafe-takeover", "human", fenceFrom(ended))).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    const journal = await f.client.observe();
    expect(journal.records.filter(row => row.kind === "controlled-notification").map(row => JSON.stringify(row)))
      .toEqual(expect.arrayContaining([expect.stringContaining("synthetic-parent-result")]));
    const terminal = { ...fenceFrom(await f.client.status()), terminalOnly: true } as const;
    expect(() => f.client.startTurn("wrong-fence", "human", terminal)).toThrow("invalid_quiet_fence");
    expect(await f.client.shutdown("terminal-stop", terminal)).toMatchObject({ state: "DISPATCHING" });
    const stopped = await waitFor(() => f.client.observe(), result => result.records
      .some(row => row.kind === "operation-receipt" && row.opId === "terminal-stop"));
    expect(stopped.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "native-exit", code: 0 }),
      expect.objectContaining({ kind: "operation-receipt", opId: "terminal-stop", state: "ACKNOWLEDGED", toolsQuiescent: false }),
    ]));
  });

  it("verifies a nested child through the pending ancestor back to the root", async () => {
    const f = fixture({ ownedChild: true, nested: true, deferChildRead: true, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    await waitFor(() => f.client.status(), s => s.turnObservation?.turnEnded === true);
    expect((await f.client.observe()).records.filter(row => row.kind === "native-child-bound")).toHaveLength(0);
    await f.client.readThread("release-proof");
    const evidence = await waitFor(() => f.client.observe(), result => result.records.filter(row => row.kind === "native-child-bound").length === 2);
    expect(evidence.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "native-child-bound", threadId: "synthetic-child", parentThreadId: "synthetic-thread" }),
      expect.objectContaining({ kind: "native-child-bound", threadId: "synthetic-grandchild", parentThreadId: "synthetic-child", rootThreadId: "synthetic-thread" }),
    ]));
  });

  it.each([
    ["session", "native_child_binding_mismatch"], ["parent", "native_child_binding_mismatch"],
    ["source", "native_child_binding_mismatch"],
    ["root-turn", "native_child_turn_mismatch"], ["missing", "native_child_read_unconfirmed"],
  ])("refuses a native child with unconfirmed %s", async (childRefusal, code) => {
    const f = fixture({ ownedChild: true, childRefusal, noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    expect(await waitFor(() => f.client.status(), s => s.runtime === "UNKNOWN")).toMatchObject({ code, toolsQuiescent: false });
    expect((await f.client.observe()).records.some(row => row.kind === "native-child-bound")).toBe(false);
    await expect(f.client.startTurn("do-not-replay", "synthetic input")).rejects.toThrow("runtime_unknown");
  });

  it("leaves a missing child ownership response UNKNOWN without opening the writer fence", async () => {
    const f = fixture({ ownedChild: true, childRefusal: "timeout", noTool: true });
    await f.start(); await readyThread(f);
    await f.client.startTurn("parent-turn", "synthetic input");
    const pending = await waitFor(() => f.client.status(), s => s.turnObservation?.turnEnded === true);
    expect(await f.client.startTurn("held-while-unproven", "synthetic", fenceFrom(pending))).toMatchObject({ state: "UNKNOWN", code: "quiet_fence_changed" });
    expect(await waitFor(() => f.client.status(), s => s.runtime === "UNKNOWN", 8_000))
      .toMatchObject({ code: "native_child_read_unconfirmed", toolsQuiescent: false });
    expect((await f.client.observe()).records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "native-child-read-diagnostic", purpose: "ownership", attempt: 1, outcome: "timeout" }),
    ]));
    expect(f.counts().filter(row => row.method === "turn/start")).toHaveLength(1);
  }, 12_000);

  it.each(["invalid", "large"])("preserves pending intent on %s native frames", async (badFrame) => {
    const f = fixture({ badFrame }); await f.start(); await readyThread(f);
    await f.client.readThread("read");
    const status = await waitFor(() => f.client.status(), (s) => s.runtime === "UNKNOWN");
    expect(status.code).toBe("native_protocol_or_frame_error");
    expect(await f.client.readThread("read")).toMatchObject({ state: "UNKNOWN" });
    expect(f.counts().filter((c) => c.method === "thread/read")).toHaveLength(1);
  });

  it("rejects non-boundary cursors, extra native/env parameters and cross-task bindings", async () => {
    const f = fixture(); await f.start();
    await expect(f.client.observe("1")).rejects.toThrow("invalid_cursor_boundary");
    await expect(f.client.observe("-1")).rejects.toThrow("invalid_cursor");
    const envelope = { version: 1, bindingHash: codexBridgeBindingHash(f.launch.binding) };
    await expect(invoke(f.root, JSON.stringify({ ...envelope, kind: "initialize", opId: "init", env: { TOKEN: "synthetic" } }))).rejects.toThrow("invalid_shape");
    await expect(invoke(f.root, JSON.stringify({ ...envelope, bindingHash: "0".repeat(64), kind: "status" }))).rejects.toThrow("binding_mismatch");
    expect(f.counts().some((c) => c.method === "initialize")).toBe(false);
  });

  it.each(["symlink", "permissions", "hash", "env", "home-link", "socket-link"])("rejects unsafe %s launch before spawning", async (caseName) => {
    const f = fixture();
    if (caseName === "symlink") { fs.renameSync(path.join(f.root, "launch.json"), path.join(f.root, "real-launch.json")); fs.symlinkSync("real-launch.json", path.join(f.root, "launch.json")); }
    if (caseName === "permissions") fs.chmodSync(path.join(f.root, "launch.json"), 0o644);
    if (caseName === "hash") fs.appendFileSync(f.launch.executable, "\n// changed\n");
    if (caseName === "env") fs.writeFileSync(path.join(f.root, "launch.json"), JSON.stringify({ ...f.launch, env: { TOKEN: "synthetic" } }), { mode: 0o600 });
    if (caseName === "home-link") fs.symlinkSync(path.join(f.root, "scenario.json"), path.join(f.launch.binding.home, "auth-link.json"));
    if (caseName === "socket-link") fs.symlinkSync("missing-socket", path.join(f.root, "control.sock"));
    await expect(f.start()).rejects.toThrow();
    expect(f.counts()).toEqual([]);
    expect(fs.existsSync(path.join(f.root, "launch-intent.json"))).toBe(false);
  });


  it.each([60 * 1024, 1024 * 1024])("delivers a %i-byte escaped initial prompt once and hashes all native user-message echoes before journaling", async size => {
    const f = fixture({ fastTurn:true, echoInput:true }); await f.start(); await readyThread(f);
    const input = "\\".repeat(size);
    await f.client.startTurn("initial-large", input);
    await waitFor(() => f.client.status(), s => s.operations?.find(op => op.opId === "initial-large")?.state === "ACKNOWLEDGED");
    await f.client.readThread("read-echo");
    await waitFor(() => f.client.status(), s => s.operations?.find(op => op.opId === "read-echo")?.state === "ACKNOWLEDGED");
    const journal = await f.client.observe();
    const serialized = JSON.stringify(journal.records);
    expect(Buffer.byteLength(serialized)).toBeLessThan(64 * 1024);
    expect(serialized).not.toContain(input.slice(0, 100));
    const intent = journal.records.find(r => r.kind === "operation-intent" && r.opId === "initial-large");
    expect(intent?.command).toMatchObject({ inputSha256:sha(input), inputBytes:size });
    expect(intent?.command).not.toHaveProperty("input");
    const messages = journal.records.filter(r => r.kind === "native-notification" || r.kind === "controlled-notification" || r.kind === "native-response");
    const content = [{type:"text",text:input,text_elements:[]}];
    const summary = {type:"userMessage",id:"initial-user-message",contentSha256:sha(JSON.stringify(content, (_, value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b))) : value)),contentBytes:Buffer.byteLength(JSON.stringify(content))};
    expect(messages.find(r => (r.message as any)?.method === "item/started")?.message).toMatchObject({params:{item:summary}});
    expect(messages.find(r => r.kind === "native-response" && r.opId === "initial-large")?.message).toMatchObject({result:{turn:{items:[summary]}}});
    expect(messages.find(r => r.kind === "native-response" && r.opId === "read-echo")?.message).toMatchObject({result:{thread:{turns:[{items:[summary]}]}}});
    const receiptIndex = journal.records.findIndex(r => r.kind === "operation-receipt" && r.opId === "initial-large");
    expect(journal.records.every((r,i) => r.kind !== "controlled-notification" || i > receiptIndex)).toBe(true);
    expect(f.counts().filter(c => c.method === "turn/start")).toHaveLength(1);
    expect(f.counts().find(c => c.kind === "turn-input")).toMatchObject({inputSha256:sha(input),inputBytes:size});
    expect((await f.client.status()).runtime).toBe("LIVE");
  });
});

const realExecutable = process.env.CODEX_CONTROLLED_BRIDGE_TEST_EXECUTABLE;
const bundledNativeArgs = codexControlledNativeCommand(realExecutable ?? "/codex", sha(fs.readFileSync(helper)));
const bundledSubagentsEnabled = !bundledNativeArgs.includes("agents.enabled=false");
it.skipIf(!realExecutable)("optional real Codex initialize/thread start/read uses empty private HOME and zero model requests", async () => {
  const f = fixture({}, realExecutable);
  let modelRequests = 0;
  const upstream = http.createServer((request, response) => { modelRequests++; request.resume(); response.writeHead(418); response.end('{"error":"no model requests in handshake"}'); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("owned upstream address missing");
  const config = `model = "private-no-model"\nmodel_provider = "private_no_model"\ncli_auth_credentials_store = "file"\napproval_policy = "never"\nsandbox_mode = "read-only"\n[model_providers.private_no_model]\nname = "Private bridge handshake"\nbase_url = "http://127.0.0.1:${address.port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`;
  fs.writeFileSync(path.join(f.launch.binding.home, ".codex/config.toml"), config, { mode: 0o600 });
  try {
    await f.start(); await f.client.initialize("initialize"); await waitFor(() => f.client.status(), (s) => s.initialized === true);
    await f.client.startThread("thread-start"); const original = await waitFor(() => f.client.status(), (s) => !!s.threadId);
    await f.client.readThread("read"); const after = await waitFor(() => f.client.status(), (s) => s.runtime === "UNKNOWN" || ["ACKNOWLEDGED", "REJECTED"].includes(s.operations?.find((op) => op.opId === "read")?.state ?? ""));
    if (after.runtime === "UNKNOWN" || after.operations?.find((op) => op.opId === "read")?.state === "REJECTED") {
      const observed = await f.client.observe();
      const response = observed.records.find((r) => r.kind === "native-response" && r.opId === "read")?.message as { error?: { code?: unknown; message?: unknown }; result?: { thread?: Record<string, unknown> } } | undefined;
      const thread = response?.result?.thread;
      throw new Error(JSON.stringify({ code: after.code, nativeErrorCode: response?.error?.code, model: thread?.model, modelProvider: thread?.modelProvider, cwdMatches: thread?.cwd === f.launch.binding.cwd, threadMatches: thread?.id === original.threadId }));
    }
    expect(after.native).toEqual(original.native); expect(after.threadId).toBe(original.threadId); expect(after.activeTurnId).toBeUndefined();
    const events = await f.client.observe();
    const methods = events.records.filter((r) => r.kind === "operation-intent").map((r) => r.method);
    expect(methods).toEqual(["initialize", "thread/start", "thread/read"]);
    expect(modelRequests).toBe(0); expect(fs.existsSync(path.join(f.launch.binding.home, ".codex/auth.json"))).toBe(false);
  } finally { await f.stop(); await new Promise<void>((resolve) => upstream.close(() => resolve())); }
});

it.skipIf(!realExecutable)("real Codex keeps thread identity or reports the empty rollout header", async () => {
  const f = fixture({}, realExecutable);
  const { home, cwd, model, modelProvider } = f.launch.binding;
  const codexHome = path.join(home, ".codex");
  fs.writeFileSync(path.join(codexHome, "config.toml"), [
    'model = "private-no-model"',
    'model_provider = "private_no_model"',
    'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false',
    '[model_providers.private_no_model]',
    'name = "No model requests in this fixture"',
    'base_url = "http://127.0.0.1:9/v1"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
  ].join("\n"), { mode: 0o600 });
  const child = spawn(f.launch.executable, bundledNativeArgs.slice(1), {
    cwd, env: { HOME: home, CODEX_HOME: codexHome, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(child, "exit");
  const input = createInterface({ input: child.stdout });
  const frames = input[Symbol.asyncIterator]();
  type Reply = { id: number; error?: { code: number; message: string }; result?: { thread?: { id: string; sessionId: string; path: string } } };
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  let nextId = 0;
  const request = async (method: string, params: object): Promise<Reply> => {
    const id = ++nextId;
    send({ id, method, params });
    for (;;) {
      const frame = await frames.next();
      if (frame.done) throw new Error("pinned native app server exited before replying");
      const reply = JSON.parse(frame.value) as Reply;
      if (reply.id === id) return reply;
    }
  };
  try {
    expect((await request("initialize", { clientInfo: { name: "fixture", version: "1" }, capabilities: {
      experimentalApi: false, explicitGatewayOauth: true,
    } })).error).toBeUndefined();
    send({ method: "initialized" });
    const { result } = await request("thread/start", { cwd, model, modelProvider, sandbox: "read-only", approvalPolicy: "never", ephemeral: false });
    const thread = result?.thread;
    if (!thread?.path || !thread.path.startsWith(path.join(codexHome, "sessions") + path.sep)) throw new Error("unexpected synthetic rollout path");
    const prior = await request("thread/read", { threadId: thread.id, includeTurns: false });
    expect(prior.result?.thread?.sessionId).toBe(thread.sessionId);
    // Reproduce open-before-header without delaying Git or modifying the native executable.
    const saved = path.join(f.root, "saved-rollout");
    if (fs.existsSync(thread.path)) fs.renameSync(thread.path, saved);
    fs.mkdirSync(path.dirname(thread.path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(thread.path, "", { flag: "wx", mode: 0o600 });
    const read = await request("thread/read", { threadId: thread.id, includeTurns: false });
    if (read.error) {
      expect(read.error.code).toBe(-32603);
      expect(read.error.message).toBe(`failed to read thread: thread-store internal error: failed to read session metadata ${thread.path}: rollout at ${thread.path} is empty`);
    } else {
      expect(read.result?.thread).toMatchObject({ id: thread.id, sessionId: thread.sessionId });
    }
    fs.unlinkSync(thread.path);
    if (fs.existsSync(saved)) fs.renameSync(saved, thread.path);
    const recovered = await request("thread/read", { threadId: thread.id, includeTurns: false });
    expect(recovered.result?.thread).toMatchObject({ id: thread.id, sessionId: thread.sessionId });
  } finally {
    input.close();
    child.kill("SIGKILL");
    await exited;
  }
}, 20_000);

it.skipIf(!realExecutable).each(bundledSubagentsEnabled ? [false, true] : [false])("pinned Codex honors the bridge subagent policy (follow-up: %s)", async (followup) => {
  const f = fixture({}, realExecutable);
  const parentPrompt = "parent work for pinned native test";
  const childPrompt = "owned child work for pinned native test";
  const followupPrompt = "owned child follow-up for pinned native test";
  const responses = new Set<string>();
  let toolsAdvertised = false;
  let permitChild: () => void = () => undefined;
  const childRelease = new Promise<void>(resolve => { permitChild = resolve; });
  let permitFollowup: () => void = () => undefined;
  const followupRelease = new Promise<void>(resolve => { permitFollowup = resolve; });
  const upstream = http.createServer(async (request, response) => {
    try {
      if (request.url !== "/v1/responses") { response.writeHead(404).end(); return; }
      let body = "";
      for await (const chunk of request) body += chunk;
      const { input, tools } = JSON.parse(body);
      toolsAdvertised ||= (JSON.stringify(tools) ?? "").includes('"name":"spawn_agent"');
      const child = Array.isArray(input) && input.some(item => item.type === "agent_message" && item.recipient === "/root/worker");
      const send = (answer: string, id: string) => response.writeHead(200, { "content-type": "text/event-stream" })
        .end(responseStream(answer, f.launch.binding.model, id));
      const sendTool = (name: string, args: Record<string, unknown>) => {
        const item = { type: "function_call", call_id: `call-${name}`, namespace: "collaboration", name, arguments: JSON.stringify(args) };
        const completed = { id: `resp-${name}`, object: "response", status: "completed", model: f.launch.binding.model, output: [item],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
        response.writeHead(200, { "content-type": "text/event-stream" }).end([
          { type: "response.created", response: { ...completed, output: [] } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: completed },
        ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      };
      if (!bundledSubagentsEnabled) {
        responses.add(child ? "unexpected-child" : "parent");
        send("synthetic-visible-parent-result", "parent-only");
      } else if (child) {
        const second = body.includes(followupPrompt);
        responses.add(second ? "child-followup" : "child");
        await (second ? followupRelease : childRelease);
        send("synthetic-private-child-result", second ? "child-followup" : "child");
      } else if (body.includes(parentPrompt) && !responses.has("spawn")) {
        responses.add("spawn");
        sendTool("spawn_agent", { message: childPrompt, task_name: "worker", fork_turns: "none" });
      } else if (!responses.has("wait")) {
        responses.add("wait");
        sendTool("wait_agent", {});
      } else if (followup && !responses.has("followup")) {
        responses.add("followup");
        sendTool("followup_task", { target: "worker", message: followupPrompt });
      } else {
        responses.add("parent");
        send("synthetic-visible-parent-result", "parent");
      }
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("owned upstream address missing");
  const config = [
    'model = "private-no-model"',
    'model_provider = "private_no_model"',
    'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false',
    '[agents]',
    'enabled = true',
    '[features]',
    'multi_agent_v2 = true',
    '[model_providers.private_no_model]',
    'name = "Local model fixture"',
    `base_url = "http://127.0.0.1:${address.port}/v1"`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
  ].join("\n");
  fs.writeFileSync(path.join(f.launch.binding.home, ".codex/config.toml"), config, { mode: 0o600 });
  try {
    await f.start();
    await f.client.initialize("initialize");
    await waitFor(() => f.client.status(), (status) => status.initialized === true, 10_000);
    await f.client.startThread("thread-start");
    const started = await waitFor(() => f.client.status(), (status) => !!status.threadId, 10_000);
    await f.client.startTurn("start-original", parentPrompt);
    if (!bundledSubagentsEnabled) {
      const ended = await waitFor(() => f.client.status(), value => value.turnObservation?.turnEnded === true, 15_000);
      expect(ended).toMatchObject({ runtime: "LIVE", turnObservation: { turnEnded: true, activeChildThreads: 0 } });
      expect(toolsAdvertised).toBe(false);
      expect(responses).toEqual(new Set(["parent"]));
      const records = (await f.client.observe()).records;
      expect(records).toContainEqual(expect.objectContaining({ kind: "native-started", argvHash: sha(canonical(bundledNativeArgs)) }));
      return;
    }
    const waiting = await waitFor(() => f.client.status(), (value) => value.runtime === "UNKNOWN" ||
      Boolean(value.turnObservation?.activeChildThreads && responses.has("child")), 15_000);
    expect(waiting).toMatchObject({ runtime: "LIVE", turnObservation: { activeChildThreads: 1 } });
    permitChild();
    if (followup) {
      const rootEnded = await waitFor(() => f.client.status(), value => value.runtime === "UNKNOWN" ||
        (value.turnObservation?.turnEnded === true && responses.has("child-followup")), 15_000);
      expect(rootEnded).toMatchObject({ runtime: "LIVE", turnObservation: { turnEnded: true, activeChildThreads: 1 } });
      expect(rootEnded.turnObservation?.terminalStopReady).toBeUndefined();
      permitFollowup();
      await waitFor(() => f.client.observe(), observed => observed.records.filter(row => row.kind === "native-child-evidence" && row.method === "turn/completed").length === 2, 15_000);
    }
    const expectedChildren = followup ? 1 : 0;
    const done = await waitFor(() => f.client.status(), (value) => value.runtime === "UNKNOWN" ||
      Boolean(value.turnObservation?.turnEnded && value.turnObservation?.activeChildThreads === expectedChildren
        && (!followup || value.turnObservation.terminalStopReady)), 15_000);
    expect(done).toMatchObject({ runtime: "LIVE", threadId: started.threadId, turnObservation: { turnEnded: true, activeChildThreads: expectedChildren } });
    expect(responses).toEqual(new Set(["spawn", "child", "wait", "parent", ...(followup ? ["followup", "child-followup"] : [])]));
    const journal = await f.client.observe();
    expect(journal.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "native-child-bound", parentThreadId: started.threadId! }),
      expect.objectContaining({ kind: "native-child-evidence", method: "turn/completed", status: "completed" }),
      expect.objectContaining({ kind: "turn-ended", status: "completed" }),
    ]));
    const projection = JSON.stringify(journal.records.filter(row => row.kind === "controlled-notification"));
    expect(projection).toContain("synthetic-visible-parent-result");
    expect(projection).not.toContain("synthetic-private-child-result");
    expect(JSON.stringify(journal.records.filter(row => row.kind === "native-child-evidence"))).not.toContain("synthetic-private-child-result");
    let final = done;
    if (!followup) {
      await f.client.startTurn("pinned-manual-turn", "synthetic manual continuation", fenceFrom(done));
      final = await waitFor(() => f.client.status(), value => value.runtime === "UNKNOWN" ||
        Boolean(value.turnObservation?.turnEnded && value.turnObservation.turnId !== done.turnObservation?.turnId), 10_000);
      expect(final).toMatchObject({ runtime: "LIVE", turnObservation: { turnEnded: true, activeChildThreads: 0 } });
    }
    expect(await f.client.shutdown("native-confirmed-stop", { ...fenceFrom(final), ...(followup ? { terminalOnly: true } : {}) }))
      .toMatchObject({ state: "DISPATCHING" });
    const stopped = await waitFor(() => f.client.observe(), observed => observed.records
      .some(row => row.kind === "operation-receipt" && row.opId === "native-confirmed-stop"), 10_000);
    expect(stopped.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "native-exit", code: 0 }),
      expect.objectContaining({ kind: "operation-receipt", opId: "native-confirmed-stop", state: "ACKNOWLEDGED", toolsQuiescent: false }),
    ]));
  } finally {
    permitChild();
    permitFollowup();
    await f.stop();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}, 65_000);
