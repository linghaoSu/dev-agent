import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseAgentTranscript } from "../packages/shared/src/agent-transcript.ts";
import type { CodexBridgeObservation, CodexBridgeStatus } from "../packages/runner/src/codex-controlled-bridge.ts";
import { assertControlledNative, controlledBridgeBindingHash, controlledDispatchBodyHash, dispatchControlledOperation, dispatchInitialControlledTurn, observeControlledTask, projectControlledJournal,
  type ControlledTaskRuntime } from "../apps/server/src/task-control-coordinator.ts";
import { createTaskControl, dispatchTaskControl, reduceTaskControl, requestTaskControl, taskControlHash, registerTaskControlInitialTurn, claimTaskControlInitialTurn, markTaskControlInitialTurnUnknown,
  type TaskControlAction, type TaskControlClaim, type TaskControlLaunch } from "../apps/server/src/task-control.ts";

const h = (value: string) => taskControlHash(value), key = randomBytes(32);
const birth = { platform: "linux" as const, pid: 123, startTicks: "98765", bootId: "00000000-0000-0000-0000-000000000001" };
const launch: TaskControlLaunch = { taskId: "coordinator-task", userId: 79, credentialId: "individual-credential", provider: "default", model: "gpt-test", modelProvider: "openai",
  cwd: "/workspace/repo", home: "/private/task-home", executableHash: h("binary"), backend: "ax", route: { name: "owned-route", atespace: "owned-space" },
  initialExecutionId: "initial-execution", initialRequestHash: h("request") };
const native = { processId: "original-guest-process", pid: birth.pid, birthTime: taskControlHash(birth), threadId: "original-thread", model: launch.model,
  modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
const claim: TaskControlClaim = { taskId: launch.taskId, runOwner: "owned-worker" };
const initial = () => reduceTaskControl(createTaskControl(launch, h("task-facts")), { kind: "bind_native", native, initialTurnId: "original-auto-turn", receiptHash: h("initial-start") });
const requested = () => requestTaskControl(initial(), "takeover", { opId: "public-first-input", observedEpoch: 0, userId: 79, accessLevel: 30, connectionId: "paired-cli", text: "PRIVATE_FIRST_INPUT" }, key);
const status = (): CodexBridgeStatus => ({ kind: "status", runtime: "LIVE", native: { pid: birth.pid, birth }, threadId: native.threadId, activeTurnId: "original-auto-turn",
  toolsQuiescent: false, capabilities: { watch: true, takeover: false } });

function fixture(value = requested()) {
  let state = value;
  const store = {
    get: vi.fn(async () => state),
    apply: vi.fn(async (input: TaskControlClaim & { action: TaskControlAction }) => (state = reduceTaskControl(state, input.action))),
    claimDispatch: vi.fn(async (input: TaskControlClaim & { opId: string }) => { const result = dispatchTaskControl(state, input.opId, key); state = result.state; return result.command; }),
  };
  const runtime: ControlledTaskRuntime = { executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash, processId: native.processId,
    client: { status: vi.fn(async () => status()), observe: vi.fn(), interruptTurn: vi.fn(async (opId: string) => {
      const command = { version: 1, bindingHash: controlledBridgeBindingHash(state), kind: "turn-interrupt", opId, turnId: "original-auto-turn" };
      return { opId, kind: "turn-interrupt" as const, bodyHash: taskControlHash(command), state: "DISPATCHING" as const };
    }), startTurn: vi.fn() } };
  return { store, runtime, state: () => state };
}

function initialFixture() {
  const registered = registerTaskControlInitialTurn(createTaskControl(launch, h("task-facts")), {
    native, freshThreadReceiptHash:h("actual-fresh-thread-receipt"), prompt:"PRIVATE_ORIGINAL_AUTO_PROMPT",
  }, key);
  let state = registered;
  const store = {
    get: vi.fn(async () => state),
    claimInitialTurn: vi.fn(async () => { const next = claimTaskControlInitialTurn(state, key); state = next.state; return next.command; }),
    markInitialTurnUnknown: vi.fn(async () => (state = markTaskControlInitialTurnUnknown(state))),
    ingestBridgeBatch: vi.fn(async (input:any) => { state=input.batch.actions.reduce(reduceTaskControl,state); return state; }),
  };
  const runtime = fixture(initial()).runtime;
  runtime.client.startTurn = vi.fn(async (opId:string,input:string) => ({opId,kind:"turn-start" as const,
    bodyHash:taskControlHash({version:1,bindingHash:controlledBridgeBindingHash(state),kind:"turn-start",opId,input}),state:"DISPATCHING" as const}));
  return { store, runtime, state:()=>state, registered };
}

describe("private controlled Task coordinator", () => {
  function readyTakeover() {
    let state = reduceTaskControl(initial(), { kind:"turn_end", nativeHash:taskControlHash(native),turnId:"original-auto-turn",epoch:0,status:"completed",receiptHash:h("actual-end") });
    state.journal = {offset:"600",lastSequence:2,lastLogCursor:"0",batches:[],turnLogs:[]};
    state = reduceTaskControl(state,{kind:"quiescence",receipt:{kind:"codex_bridge_tools_quiescent",nativeHash:taskControlHash(native),executionId:launch.initialExecutionId,
      requestHash:launch.initialRequestHash,turnId:state.activeTurn!.id,epoch:0,turnEndReceiptHash:state.activeTurn!.endReceiptHash!,journalCursor:"600",evidenceHash:h("census")}});
    return requestTaskControl(state,"takeover",{opId:"public-first-input",observedEpoch:0,userId:79,accessLevel:30,connectionId:"paired-cli",text:"PRIVATE_FIRST_INPUT"},key);
  }
  const endedStatus = ():CodexBridgeStatus => ({...status(),activeTurnId:undefined,journalOffset:"600",turnObservation:{turnId:"original-auto-turn",turnEnded:true,
    turnEndReceiptHash:h("actual-end"),activeToolItems:[],unknownNativeRequests:0,unsupportedChildThreads:false}});

  it.each(["cursor","tool","pending","end"])("only observes %s drift before a new turn dispatch claim", async change => {
    const f=fixture(readyTakeover()), current=endedStatus();
    if(change==="cursor") current.journalOffset="601";
    if(change==="tool") current.turnObservation!.activeToolItems=["late-writer"];
    if(change==="pending") current.turnObservation!.unknownNativeRequests=1;
    if(change==="end") current.turnObservation!.turnEndReceiptHash=h("other-end");
    vi.mocked(f.runtime.client.status).mockResolvedValue(current);
    const before=f.state(); expect(await dispatchControlledOperation(f.store,claim,f.runtime)).toEqual(before);
    expect(f.store.claimDispatch).not.toHaveBeenCalled(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("freezes prior quiet into the actual command and observes a bridge-side late-event rejection without another send",async()=>{
    const f=fixture(readyTakeover()); vi.mocked(f.runtime.client.status).mockResolvedValue(endedStatus());
    f.runtime.client.startTurn=vi.fn(async(opId,input,quietFence)=>({opId,kind:"turn-start" as const,bodyHash:taskControlHash({version:1,bindingHash:controlledBridgeBindingHash(f.state()),kind:"turn-start",opId,input,quietFence}),state:"UNKNOWN" as const,code:"quiet_fence_changed"}));
    const unknown=await dispatchControlledOperation(f.store,claim,f.runtime);
    expect(unknown?.mode).toBe("UNKNOWN"); expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1);
    const operation=unknown!.operations[0]!;
    expect(operation.bridgeTurnStartQuietFence).toMatchObject({journalCursor:"600",turnId:"original-auto-turn",epoch:0,nativeBirthHash:native.birthTime});
    const record={version:1 as const,bindingHash:controlledBridgeBindingHash(unknown!),sequence:3,kind:"operation-receipt",opId:operation.bridgeTurnStartOpId,
      bodyHash:operation.bridgeTurnStartBodyHash,state:"UNKNOWN",nativeDispatch:"not-sent",code:"quiet_fence_changed",threadId:native.threadId};
    const projection=projectControlledJournal(unknown!,{kind:"observe",records:[record],nextOffset:"900",hasMore:false},{offset:"600",sequence:2},text=>text);
    expect(projection.actions).toEqual([{kind:"unknown",opId:operation.opId}]);
    await dispatchControlledOperation(f.store,claim,f.runtime); expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1);
    expect(()=>projectControlledJournal(unknown!,{kind:"observe",records:[{...record,bodyHash:h("unbound-command")}],nextOffset:"900",hasMore:false},{offset:"600",sequence:2},text=>text)).toThrow("controlled_native_receipt_unknown");
    const interrupt=dispatchTaskControl(requested(),"public-first-input",key).state;
    expect(()=>projectControlledJournal(interrupt,{kind:"observe",records:[{...record,sequence:1,opId:interrupt.operations[0]!.bridgeTurnStartOpId,bodyHash:undefined}],nextOffset:"900",hasMore:false},{offset:"0",sequence:0},text=>text)).toThrow("controlled_native_receipt_unknown");
  });
  it("starts the original AUTO input once independently of human input, and never converts a helper ACK to a native start", async () => {
    const f = initialFixture();
    await dispatchInitialControlledTurn(f.store,claim,f.runtime);
    expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1);
    expect(f.runtime.client.startTurn).toHaveBeenCalledWith(f.registered.initial!.opId,"PRIVATE_ORIGINAL_AUTO_PROMPT");
    expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled();
    expect(f.state().initial?.phase).toBe("DISPATCHING"); expect(f.state().native).toBeUndefined();
    await dispatchInitialControlledTurn(f.store,claim,f.runtime);
    expect(f.store.claimInitialTurn).toHaveBeenCalledTimes(1); expect(f.runtime.client.status).toHaveBeenCalledTimes(1);
    expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1);
  });

  it("projects a failed first AUTO turn's error so the report shows why it failed", async () => {
    const f = initialFixture(); await dispatchInitialControlledTurn(f.store,claim,f.runtime);
    const before = f.state(), bindingHash=controlledBridgeBindingHash(before), turnId="initial-failed-turn";
    const failure={message:"workspace routing discovery unauthorized (401)",codexErrorInfo:"other",additionalDetails:null};
    const records:CodexBridgeObservation["records"] = [
      {version:1,bindingHash,sequence:1,kind:"operation-receipt",opId:before.initial!.opId,bodyHash:before.initial!.bodyHash,state:"ACKNOWLEDGED",threadId:native.threadId,turnId},
      {version:1,bindingHash,sequence:2,kind:"controlled-notification",message:{method:"turn/started",params:{threadId:native.threadId,turn:{id:turnId,error:null}}}},
      {version:1,bindingHash,sequence:3,kind:"controlled-notification",message:{method:"turn/completed",params:{threadId:native.threadId,turn:{id:turnId,status:"failed",error:failure}}}},
      {version:1,bindingHash,sequence:4,kind:"turn-ended",threadId:native.threadId,turnId,status:"failed",toolsQuiescent:false},
    ];
    vi.mocked(f.runtime.client.observe).mockResolvedValueOnce({kind:"observe",records,nextOffset:"3000",hasMore:false});
    await observeControlledTask(f.store,claim,f.runtime,text=>text);
    const messages=f.store.ingestBridgeBatch.mock.calls[0]![0].batch.logs.map((log:{message:string})=>JSON.parse(log.message));
    expect(messages).toContainEqual({type:"error",error:{name:"turn_failed",data:{message:failure.message}}});
    expect(messages.filter((value:{type:string})=>value.type==="error")).toHaveLength(1);
    expect(f.state().activeTurn).toMatchObject({id:turnId,status:"failed"});
  });

  it("recovers an unknown first AUTO dispatch from only its durable ACK and projects a fast completed turn in the same batch", async () => {
    const f = initialFixture(); vi.mocked(f.runtime.client.startTurn).mockRejectedValueOnce(new Error("private transport detail"));
    await dispatchInitialControlledTurn(f.store,claim,f.runtime);
    expect(f.state().mode).toBe("UNKNOWN"); expect(f.state().initial?.phase).toBe("UNKNOWN");
    await dispatchInitialControlledTurn(f.store,claim,f.runtime);
    expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1);
    const before = f.state(), bindingHash=controlledBridgeBindingHash(before), turnId="initial-fast-turn";
    const records:CodexBridgeObservation["records"] = [
      {version:1,bindingHash,sequence:1,kind:"operation-receipt",opId:before.initial!.opId,bodyHash:before.initial!.bodyHash,state:"ACKNOWLEDGED",threadId:native.threadId,turnId},
      {version:1,bindingHash,sequence:2,kind:"controlled-notification",message:{method:"turn/started",params:{threadId:native.threadId,turn:{id:turnId}}}},
      {version:1,bindingHash,sequence:3,kind:"controlled-notification",message:{method:"item/completed",params:{threadId:native.threadId,turnId,item:{id:"result",type:"agentMessage",text:"initial AUTO result"}}}},
      {version:1,bindingHash,sequence:4,kind:"controlled-notification",message:{method:"thread/tokenUsage/updated",params:{threadId:native.threadId,turnId,
        tokenUsage:{total:{inputTokens:100,cachedInputTokens:20,outputTokens:10,reasoningOutputTokens:5,totalTokens:110},last:{inputTokens:100,cachedInputTokens:20,outputTokens:10,reasoningOutputTokens:5,totalTokens:110}}}}},
      {version:1,bindingHash,sequence:5,kind:"turn-ended",threadId:native.threadId,turnId,status:"completed",toolsQuiescent:false},
    ];
    vi.mocked(f.runtime.client.observe).mockResolvedValueOnce({kind:"observe",records,nextOffset:"3000",hasMore:false});
    await observeControlledTask(f.store,claim,f.runtime,text=>text);
    expect(f.store.ingestBridgeBatch).toHaveBeenCalledTimes(1);
    const batch=f.store.ingestBridgeBatch.mock.calls[0]![0].batch;
    expect(batch.actions.map((action:TaskControlAction)=>action.kind)).toEqual(["initial_turn_ack","turn_end"]);
    expect(batch).toMatchObject({afterOffset:"0",nextOffset:"3000",afterSequence:0,nextSequence:5,usage:[{turnId,epoch:0,threadTotal:{inputTokens:100,cacheWriteInputTokens:0,totalTokens:110}}]});
    expect(batch.logs).toHaveLength(3); expect(batch.logs.every((log:any)=>log.turnId===turnId&&log.epoch===0)).toBe(true);
    expect(JSON.stringify(batch)).not.toContain("PRIVATE_ORIGINAL_AUTO_PROMPT");
    expect(f.state().initial?.phase).toBe("ACKNOWLEDGED"); expect(f.state().activeTurn).toMatchObject({id:turnId,kind:"AUTO",status:"completed"});
    expect(f.state().activeTurn?.quiescence).toBeUndefined(); expect(f.state().native).toEqual(native);
    expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1);
    for (const replacement of [{bodyHash:h("forged")},{threadId:"other-thread"},{state:"REJECTED"},{turnId:undefined}]) {
      const wrong=structuredClone(records); Object.assign(wrong[0]!,replacement);
      expect(()=>projectControlledJournal(before,{kind:"observe",records:wrong,nextOffset:"3000",hasMore:false},{offset:"0",sequence:0},text=>text)).toThrow("controlled_initial_receipt_changed");
    }
  });

  it("allows bounded bootstrap journal pages before the original start ACK but rejects unsolicited output and changed native births", async () => {
    const f=initialFixture(); await dispatchInitialControlledTurn(f.store,claim,f.runtime);
    const state=f.state(), bindingHash=controlledBridgeBindingHash(state);
    const record={version:1 as const,bindingHash,sequence:1,kind:"native-notification",message:{method:"thread/started",params:{thread:{id:native.threadId,model:launch.model,modelProvider:launch.modelProvider,cwd:launch.cwd}}}};
    const page={kind:"observe" as const,records:[record],nextOffset:"300",hasMore:true};
    expect(projectControlledJournal(state,page,{offset:"0",sequence:0},text=>text)).toMatchObject({actions:[],logs:[],nextSequence:1});
    expect(()=>projectControlledJournal(f.registered,page,{offset:"0",sequence:0},text=>text)).toThrow("controlled_initial_receipt_required");
    expect(()=>projectControlledJournal(state,{...page,records:[{...record,kind:"controlled-notification"}]},{offset:"0",sequence:0},text=>text)).toThrow("controlled_initial_receipt_required");
    // Codex reports MCP startup asynchronously, so it can follow thread start before the initial ACK.
    for (const status of ["starting","failed"]) {
      const mcp={version:1 as const,bindingHash,sequence:1,kind:"controlled-notification",message:{emittedAtMs:1793165091518,method:"mcpServer/startupStatus/updated",
        params:{threadId:native.threadId,name:"codex_apps",status,error:status==="failed"?"synthetic":null,failureReason:null}}};
      expect(projectControlledJournal(state,{...page,records:[mcp]},{offset:"0",sequence:0},text=>text)).toMatchObject({actions:[],logs:[],nextSequence:1});
      expect(()=>projectControlledJournal(state,{...page,records:[{...mcp,message:{...mcp.message,params:{...mcp.message.params,threadId:"other-thread"}}}]},{offset:"0",sequence:0},text=>text))
        .toThrow("controlled_initial_receipt_required");
    }
    expect(()=>projectControlledJournal(state,{...page,records:[{...record,kind:"controlled-notification",message:{method:"item/completed",params:{threadId:native.threadId}}}]},{offset:"0",sequence:0},text=>text))
      .toThrow("controlled_initial_receipt_required");
    const changed=initialFixture(); vi.mocked(changed.runtime.client.status).mockResolvedValueOnce({...status(),native:{pid:birth.pid,birth:{...birth,startTicks:"98766"}}});
    await expect(dispatchInitialControlledTurn(changed.store,claim,changed.runtime)).rejects.toThrow("controlled_native_birth_changed");
    expect(changed.store.claimInitialTurn).not.toHaveBeenCalled(); expect(changed.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("does no runtime I/O or control mutation when no input was requested", async () => {
    const f = fixture(initial());
    expect(await dispatchControlledOperation(f.store, claim, f.runtime)).toEqual(initial());
    expect(f.runtime.client.status).not.toHaveBeenCalled(); expect(f.store.claimDispatch).not.toHaveBeenCalled(); expect(f.store.apply).not.toHaveBeenCalled();
    expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("dispatches one bound interrupt without sending the pending human text", async () => {
    const f = fixture();
    await dispatchControlledOperation(f.store, claim, f.runtime);
    expect(f.runtime.client.interruptTurn).toHaveBeenCalledTimes(1); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(f.runtime.client.interruptTurn).mock.calls)).not.toContain("PRIVATE_FIRST_INPUT");
    expect(f.state().operations[0]!.phase).toBe("DISPATCHING"); expect(f.state().mode).toBe("REQUESTING");
    await dispatchControlledOperation(f.store, claim, f.runtime);
    expect(f.store.claimDispatch).toHaveBeenCalledTimes(1); expect(f.runtime.client.interruptTurn).toHaveBeenCalledTimes(1);
    expect(f.state().native).toEqual(native);
  });

  it("leaves an unknown transport pending and never sends that operation again", async () => {
    const f = fixture(); vi.mocked(f.runtime.client.interruptTurn).mockRejectedValueOnce(new Error("sensitive transport detail"));
    const state = await dispatchControlledOperation(f.store, claim, f.runtime);
    expect(state?.mode).toBe("UNKNOWN"); expect(state?.pendingOpId).toBe("public-first-input");
    await dispatchControlledOperation(f.store, claim, f.runtime);
    expect(f.runtime.client.interruptTurn).toHaveBeenCalledTimes(1); expect(f.store.claimDispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state)).not.toContain("sensitive transport detail");
  });

  it("does not turn an immediate helper ACK into a native turn receipt", async () => {
    const f = fixture(), original = f.runtime.client.interruptTurn;
    f.runtime.client.interruptTurn = vi.fn(async (opId: string, turnId: string) => ({ ...await original(opId, turnId), state: "ACKNOWLEDGED" as const }));
    await dispatchControlledOperation(f.store, claim, f.runtime);
    expect(f.state().operations[0]!.phase).toBe("DISPATCHING"); expect(f.state().operations[0]!.interruptReceiptHash).toBeUndefined();
    expect(f.store.apply).not.toHaveBeenCalled();
  });

  it("refuses PID reuse, changed thread/route/initial request before claiming dispatch", async () => {
    for (const replacement of [{ native: { pid: birth.pid, birth: { ...birth, startTicks: "98766" } } }, { threadId: "another-thread" }, { runtime: "UNKNOWN" as const }]) {
      const f = fixture(); vi.mocked(f.runtime.client.status).mockResolvedValueOnce({ ...status(), ...replacement });
      await expect(dispatchControlledOperation(f.store, claim, f.runtime)).rejects.toThrow(); expect(f.store.claimDispatch).not.toHaveBeenCalled();
    }
    const f = fixture();
    expect(() => assertControlledNative(f.state(), { ...f.runtime, processId: "another-guest-process" }, status())).toThrow("controlled_runtime_changed");
    expect(() => assertControlledNative(f.state(), { ...f.runtime, requestHash: h("changed") }, status())).toThrow("controlled_runtime_changed");
  });

  it("reduces only the exact durable interrupt ACK, then end; neither receipt grants HUMAN", () => {
    const dispatched = dispatchTaskControl(requested(), "public-first-input", key), op = dispatched.state.operations[0]!;
    const records = [
      { version: 1 as const, bindingHash: controlledBridgeBindingHash(dispatched.state), sequence: 1, kind: "operation-receipt", opId: op.bridgeInterruptOpId,
        bodyHash: controlledDispatchBodyHash(dispatched.state, dispatched.command), state: "ACKNOWLEDGED", threadId: native.threadId },
      { version: 1 as const, bindingHash: controlledBridgeBindingHash(dispatched.state), sequence: 2, kind: "turn-ended", threadId: native.threadId,
        turnId: "original-auto-turn", status: "interrupted", toolsQuiescent: false },
    ];
    const result = projectControlledJournal(dispatched.state, { kind: "observe", records, nextOffset: "600", hasMore: false }, { offset: "0", sequence: 0 }, text => text);
    const state = result.actions.reduce(reduceTaskControl, dispatched.state);
    expect(state.mode).toBe("REQUESTING"); expect(state.activeTurn?.status).toBe("interrupted"); expect(state.activeTurn?.quiescence).toBeUndefined();
    expect(result.logs).toEqual([]); expect(result.nextSequence).toBe(2);
    const bad = structuredClone(records); bad[0]!.bodyHash = h("forged-body");
    expect(() => projectControlledJournal(dispatched.state, { kind: "observe", records: bad, nextOffset: "600", hasMore: false }, { offset: "0", sequence: 0 }, text => text)).toThrow();
  });

  it("keeps natural completion and a late no-dispatch interrupt distinct from native ACK and requires quiet before handoff", () => {
    const dispatched=dispatchTaskControl(requested(),"public-first-input",key), operation=dispatched.state.operations[0]!, bindingHash=controlledBridgeBindingHash(dispatched.state);
    const end={version:1 as const,bindingHash,sequence:1,kind:"turn-ended",threadId:native.threadId,turnId:"original-auto-turn",status:"completed",toolsQuiescent:false};
    const receipt={version:1 as const,bindingHash,sequence:2,kind:"operation-receipt",opId:operation.bridgeInterruptOpId,
      bodyHash:controlledDispatchBodyHash(dispatched.state,dispatched.command),state:"ACKNOWLEDGED",threadId:native.threadId,turnId:"original-auto-turn",nativeDispatch:"not-needed",turnEndReceiptHash:taskControlHash(end)};
    const result=projectControlledJournal(dispatched.state,{kind:"observe",records:[end,receipt],nextOffset:"600",hasMore:false},{offset:"0",sequence:0},text=>text);
    expect(result.actions.map(a=>a.kind)).toEqual(["turn_end","interrupt_already_ended"]);
    const ended=result.actions.reduce(reduceTaskControl,dispatched.state);
    expect(ended.mode).toBe("REQUESTING"); expect(ended.operations[0]).toMatchObject({phase:"ACKNOWLEDGED",interruptOutcome:"already_ended"});
    expect(ended.activeTurn).toMatchObject({kind:"AUTO",status:"completed"}); expect(ended.activeTurn?.quiescence).toBeUndefined();
    expect(()=>reduceTaskControl(ended,{kind:"advance_handoff",opId:operation.opId})).toThrow("handoff_quiescence_required");
    expect(()=>reduceTaskControl(ended,{kind:"interrupt_ack",opId:operation.opId,bridgeOpId:operation.bridgeInterruptOpId,
      bridgeBodyHash:receipt.bodyHash,nativeHash:taskControlHash(native),turnId:"original-auto-turn",receiptHash:taskControlHash(receipt)})).toThrow("interrupt_receipt_changed");
    for (const change of [{nativeDispatch:"unknown"},{turnEndReceiptHash:h("fake end")},{turnId:"other-turn"}]) {
      expect(()=>projectControlledJournal(dispatched.state,{kind:"observe",records:[end,{...receipt,...change}],nextOffset:"600",hasMore:false},{offset:"0",sequence:0},text=>text)).toThrow();
    }
    expect(()=>projectControlledJournal(dispatched.state,{kind:"observe",records:[{...receipt,sequence:1}],nextOffset:"300",hasMore:false},{offset:"0",sequence:0},text=>text)).toThrow("ended_interrupt_receipt_changed");
  });

  it("projects complete bound assistant/command frames and ignores private input provenance", () => {
    const state = initial(), bindingHash = controlledBridgeBindingHash(state);
    const observation: CodexBridgeObservation = { kind: "observe", nextOffset: "900", hasMore: false, records: [
      { version: 1, bindingHash, sequence: 1, kind: "operation-intent", command: { input: "PRIVATE_FIRST_INPUT" } },
      { version: 1, bindingHash, sequence: 2, kind: "native-notification", message: { method: "item/completed", params: { raw: "SECRET_RAW" } } },
      { version: 1, bindingHash, sequence: 3, kind: "controlled-notification", message: { method: "item/completed", params: { threadId: native.threadId, turnId: "original-auto-turn",
        item: { id: "assistant", type: "agentMessage", text: "result SECRET_SYNTHETIC", privateConfig: "SECRET_RAW" } } } },
      { version: 1, bindingHash, sequence: 4, kind: "controlled-notification", message: { method: "item/completed", params: { threadId: native.threadId, turnId: "original-auto-turn",
        item: { id: "command", type: "commandExecution", command: "pnpm test", aggregatedOutput: "PASS", exitCode: 0, status: "completed" } } } },
    ] };
    const result = projectControlledJournal(state, observation, { offset: "0", sequence: 0 }, text => text.replace("SECRET_SYNTHETIC", "[REDACTED]"));
    expect(result.logs).toHaveLength(2); expect(result.logs.every(log => log.turnId === "original-auto-turn" && log.epoch === 0)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_FIRST_INPUT"); expect(JSON.stringify(result)).not.toContain("SECRET_RAW");
    expect(JSON.stringify(result)).not.toContain("SECRET_SYNTHETIC"); expect(JSON.parse(result.logs[1]!.message).item).toMatchObject({ type: "command_execution", exit_code: 0 });
  });

  it("rejects journal gaps, changed turn bindings and runtime requests without advancing a cursor", () => {
    const state = initial(), bindingHash = controlledBridgeBindingHash(state);
    const record = { version: 1 as const, bindingHash, sequence: 1, kind: "turn-ended", threadId: native.threadId, turnId: "another-turn", status: "completed" };
    const observe = (records: CodexBridgeObservation["records"]) => projectControlledJournal(state, { kind: "observe", records, nextOffset: "500", hasMore: false }, { offset: "0", sequence: 0 }, text => text);
    expect(() => observe([record])).toThrow("controlled_turn_receipt_changed");
    expect(() => observe([{ ...record, sequence: 2 }])).toThrow("controlled_journal_gap");
    expect(() => observe([{ ...record, kind: "native-server-request" }])).toThrow("unsupported_native_server_request");
    expect(() => observe([{ ...record, kind: "native-exit" }])).toThrow("controlled_native_exited");
    expect(() => observe([{ ...record, kind: "runtime-unknown", code: "native_turn_binding_mismatch" }])).toThrow("native_turn_binding_mismatch");
    expect(() => observe([{ ...record, kind: "runtime-unknown" }])).toThrow("controlled_runtime_unknown");
    expect(() => observe([{ ...record, turnId: "original-auto-turn", status: ["completed"] }])).toThrow("controlled_turn_receipt_changed");
    expect(() => observe([{ ...record, kind: "controlled-notification", message: { method: ["turn/started"],
      params: { threadId: native.threadId, turn: { id: "original-auto-turn" } } } }])).toThrow("controlled_notification_invalid");
    expect(state.activeTurn?.status).toBe("running");
  });

  it("advances past a private child ownership retry without projecting it as root output or a result", () => {
    const state = initial(), bindingHash = controlledBridgeBindingHash(state);
    const diagnostic = { version: 1 as const, sequence: 1, bindingHash, kind: "native-child-read-diagnostic",
      purpose: "ownership", attempt: 1, outcome: "not_visible", rpcCode: -32600 };
    const after = { offset: "0", sequence: 0 }, observation = { kind: "observe" as const, nextOffset: "500", hasMore: false };
    expect(projectControlledJournal(state, { ...observation, records: [diagnostic] }, after, text => text))
      .toMatchObject({ nextSequence: 1, actions: [], logs: [] });
    const end = { version: 1 as const, sequence: 2, bindingHash, kind: "turn-ended", threadId: native.threadId,
      turnId: "original-auto-turn", status: "completed" };
    expect(projectControlledJournal(state, { ...observation, records: [diagnostic, end] }, after, text => text))
      .toMatchObject({ nextSequence: 2, actions: [{ kind: "turn_end", status: "completed" }], logs: [] });
  });

  it("keeps AUTO running while projecting live output without any user input or control command", async () => {
    const f = fixture(initial()), state = f.state(), bindingHash = controlledBridgeBindingHash(state);
    const notice = (sequence: number, method: string, params: Record<string, unknown>) => ({ version: 1 as const, bindingHash, sequence,
      kind: "controlled-notification", message: { method, params: { threadId: native.threadId, turnId: "original-auto-turn", ...params } } });
    const result = projectControlledJournal(state, { kind: "observe", nextOffset: "800", hasMore: false, records: [
      notice(1, "turn/started", { turn: { id: "original-auto-turn" } }),
      notice(2, "item/started", { item: { id: "command", type: "commandExecution", command: "pnpm test", status: "inProgress" } }),
      notice(3, "item/commandExecution/outputDelta", { itemId: "command", delta: "test still running\n" }),
      notice(4, "item/agentMessage/delta", { itemId: "assistant", delta: "I am checking the result" }),
    ] }, { offset: "0", sequence: 0 }, text => text);
    expect(result.logs).toHaveLength(4); expect(result.actions).toEqual([]);
    expect(JSON.parse(result.logs[2]!.message)).toMatchObject({ type: "controlled.output.delta", kind: "command", text: "test still running\n" });
    await dispatchControlledOperation(f.store, claim, f.runtime);
    expect(f.state().mode).toBe("AUTO"); expect(f.state().activeTurn?.status).toBe("running");
    expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("uses final complete items for reports, and omits private thread fields and partial deltas", () => {
    const state = initial(), bindingHash = controlledBridgeBindingHash(state);
    const messages = [
      { kind: "native-notification", message: { method: "thread/started", params: { thread: { id: native.threadId, model: launch.model,
        modelProvider: launch.modelProvider, cwd: launch.cwd, privateAuth: "SECRET_RAW" } } } },
      { kind: "controlled-notification", message: { method: "item/agentMessage/delta", params: { threadId: native.threadId, turnId: "original-auto-turn", itemId: "a", delta: "partial" } } },
      { kind: "controlled-notification", message: { method: "item/completed", params: { threadId: native.threadId, turnId: "original-auto-turn", item: { id: "a", type: "agentMessage", text: "complete answer" } } } },
    ];
    const result = projectControlledJournal(state, { kind: "observe", nextOffset: "800", hasMore: false,
      records: messages.map((value, index) => ({ version: 1 as const, bindingHash, sequence: index + 1, ...value })) }, { offset: "0", sequence: 0 }, text => text);
    expect(JSON.parse(result.logs[0]!.message)).toEqual({ type: "thread.started", thread_id: native.threadId, model: launch.model });
    expect(JSON.stringify(result)).not.toContain("SECRET_RAW");
    const transcript = parseAgentTranscript(result.logs.map(value => ({ ...value, timestamp: "2026-10-05T00:00:00Z" })));
    const answers = transcript.filter(value => value.kind === "assistant");
    expect(answers).toEqual([expect.objectContaining({ message: "complete answer" })]);
    expect(JSON.stringify(answers)).not.toContain("partial");
  });

  it("rejects live chunks and initial thread frames from a different turn or model", () => {
    const state = initial(), bindingHash = controlledBridgeBindingHash(state);
    for (const message of [
      { method: "item/agentMessage/delta", params: { threadId: native.threadId, turnId: "other-turn", itemId: "a", delta: "wrong" } },
      { method: "thread/started", params: { thread: { id: native.threadId, model: "other-model", modelProvider: launch.modelProvider, cwd: launch.cwd } } },
    ]) {
      expect(() => projectControlledJournal(state, { kind: "observe", nextOffset: "300", hasMore: false, records: [{ version: 1, bindingHash, sequence: 1,
        kind: message.method === "thread/started" ? "native-notification" : "controlled-notification", message }] }, { offset: "0", sequence: 0 }, text => text)).toThrow();
    }
  });

  it("projects the native cumulative usage with journal provenance without fabricating a completed turn", () => {
    const state = initial(), bindingHash = controlledBridgeBindingHash(state);
    const total = { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110 };
    const last = { ...total, inputTokens: 30, outputTokens: 5, totalTokens: 35 };
    const record = { version: 1 as const, bindingHash, sequence: 1, kind: "controlled-notification", message: { method: "thread/tokenUsage/updated",
      params: { threadId: native.threadId, turnId: "original-auto-turn", tokenUsage: { total, last, modelContextWindow: 200_000 }, privateAuth: "SECRET_RAW" } } };
    const observe = (entry = record) => projectControlledJournal(state, { kind: "observe", records: [entry], nextOffset: "300", hasMore: false }, { offset: "0", sequence: 0 }, text => text);
    const result = observe();
    expect(result.usage).toEqual([{ turnId: "original-auto-turn", epoch: 0, model: launch.model, eventId: taskControlHash(record), journalSequence: 1, threadTotal: total }]);
    expect(result.logs).toEqual([]); expect(result.actions).toEqual([]); expect(state.activeTurn?.status).toBe("running");
    expect(JSON.stringify(result)).not.toContain("SECRET_RAW");
    const bad = structuredClone(record); bad.message.params.turnId = "other-turn";
    expect(() => observe(bad)).toThrow("controlled_usage_binding_changed");
    const invalid = structuredClone(record); invalid.message.params.tokenUsage.total.totalTokens = Number.MAX_SAFE_INTEGER + 1;
    expect(() => observe(invalid)).toThrow("controlled_usage_invalid");
  });
});
