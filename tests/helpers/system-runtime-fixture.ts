// Runs inside the existing shell fixture for a system manager on desktop.
// The snapshot is synthetic. CPU and memory are allocations, never measured use.
export const runtimeFixture = String.raw`
const observedAt = "2026-12-02T14:08:16Z";
const resource = (cpuMillicores, mib) => ({cpuMillicores, memoryBytes:mib * 2**20});
const runtimes = [["codex","Codex","0.81.0","ab55"],["claude","Claude Code","2.0.0","e531"],["opencode","opencode","1.0.1","aa27"]];
const runners = runtimes.map(([id,displayName,version,hash],index)=>({
  id, displayName, version, isDefault:index===0, activeTaskCount:index===0?2:0, state:index===2?"idle":"active",
  image:"registry.example.invalid/studio/runner-"+id+"@sha256:"+hash.repeat(16)
}));
const assignments = ["canvas-kit","docs"].map((name,i)=>({
  runId:"run-"+i, actorUid:i?"75b2c893":"e301c135", sessionId:i?"session":null, request:i?resource(500,768):resource(1500,2048),
  createdAt:"2026-12-02T14:06:00Z", stopKey:(i?"b":"a").repeat(64),
  task:{id:"demo-"+i,projectPath:"example/studio/"+name,mergeRequestIid:i?25:18,trigger:"MR_ASSIGNED_REVIEW",status:"RUNNING",owner:i?"演示账号":"示例成员"}
}));
const poolPath="/api/system/substrate/worker-pool";
const runtimeResponses={
  "/api/runners":{ runners, defaultAgent:"codex", readOnly:!manager,
    defaultAgentSelection:{agent:"codex",source:"deployment",deploymentDefault:"codex",writable:manager} },
  "/api/auth-sources":{readOnly:!manager, agents:runners.map(({id},i)=>({
    agent:id, source:["apiKey","copilot","custom"][i], configured:true, nativeConfigured:!i, effortOptions:[], verified:i?null:{ok:true,code:"ok",at:observedAt}
  }))},
  [poolPath]:{observedAt, stale:false, pool:{name:"实验池 A + 实验池 B",readyReplicas:2,desiredReplicas:2},
    workers:["node-alpha","node-beta"].map((node,i)=>({
      node,uid:node,name:"worker-"+i,state:"WORKER_STATE_ACTIVE",capacity:resource(6000,8192),
      allocated:{...resource(i?0:2000,i?0:2816),actors:i?0:2},available:resource(i?6000:4000,i?8192:5376),
      templates:[{name:"标准评审",slots:i?4:2,request:resource(1500,2048)},{name:"终端会话",slots:i?10:7,request:resource(500,768)}],
      assignments:i?[]:assignments
    }))
  },
};
let poolReads=0;
const stopRequests=[];
function runtimeResponse(path,options){
  if(path===poolPath)poolReads++;
  if(path===poolPath+"/stop"){
    stopRequests.push({method:options.method,...JSON.parse(options.body)});
    return Response.json({}, {status:409});
  }
  if(path in runtimeResponses)return Response.json(runtimeResponses[path]);
}
async function verifyRuntime(){
  const q=selector=>document.querySelector(selector);
  const runner=()=>q("#system-runners");
  const workers=()=>q("#system-workers");
  const choose=part=>q('.system-rail [aria-controls="system-'+part+'"]').click();
  await waitFor(()=>q('#system-runners tbody th')&&runner().textContent.includes("已验证可用"),"runner state did not resolve");
  if(!manager){
    check(!workers()&&!poolReads&&!q("#system-routes")&&!q("#system-version")&&!q("#system-registry"),"leaked management controls");
    return;
  }
  if(lifecycle)return;
  check(innerWidth>900&&getComputedStyle(q(".view-scroll")).overflowY==="auto","runtime navigation requires desktop scroll container");
  const checkPosition=section=>{
    const header=q(".topbar").getBoundingClientRect(), pane=q(".view-scroll").getBoundingClientRect();
    const top=section.getBoundingClientRect().top;
    check(window.scrollY===0&&header.top===0&&pane.top>=header.bottom&&top>=pane.top&&top<pane.bottom,
      "navigation moved the header or missed "+section.id+" "+JSON.stringify({outer:window.scrollY,header:header.top,pane:pane.top,top}));
  };
  await waitFor(()=>q("#system-workers table"),"missing worker summary");
  check(runner().textContent.includes("部署默认")&&runner().textContent.includes("自定义 Provider")&&runner().textContent.includes("Copilot"),"missing origins");
  const open=prefix=>q("button[aria-controls="+prefix+"]");
  const toggleTheme=async (theme,title)=>{
    q('button[aria-label="'+title+'"]').click();
    await waitFor(()=>document.documentElement.dataset.theme===theme,"system theme");
    await new Promise(requestAnimationFrame);
    await Promise.allSettled(document.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished));
  };
  document.activeElement?.blur();
  q(".view-scroll").scrollTop=0;
  await capture("system-dark");
  open("runner-codex").click();
  await waitFor(()=>q("#runner-codex code")?.textContent===runners[0].image,"full image was lost");
  open("runner-claude").click();
  await waitFor(()=>q("#runner-codex").hidden&&!q("#runner-claude").hidden,"simultaneous details");
  q("#runner-claude .runtime-line .btn:last-child").click();
  check(document.activeElement===q("#system-routes"),"runner link lost focus");
  checkPosition(q("#system-routes"));
  open("runner-claude").click();
  await waitFor(()=>q("#runner-claude").hidden,"runner details still open");
  choose("workers");
  check(document.activeElement===workers(),"worker landmark not focused");
  checkPosition(workers());
  open("worker-node-alpha").click();
  await waitFor(()=>!q("#worker-node-alpha").hidden,"missing worker details");
  check(q('#worker-node-alpha a').getAttribute("href")==="/tasks?scope=all&task=demo-0","broken task link");
  check(!workers().outerHTML.includes(assignments[0].stopKey),"stopKey exposed in DOM");
  await capture("worker-dark");
  await toggleTheme("light","切换到浅色主题");
  await capture("worker-light");
  open("worker-node-alpha").click();
  await waitFor(()=>q("#worker-node-alpha").hidden,"worker details still open");
  choose("runners");
  check(document.activeElement===runner(),"runner landmark not focused");
  checkPosition(runner());
  document.activeElement?.blur();
  q(".view-scroll").scrollTop=0;
  await capture("system-light");
  await toggleTheme("dark","切换到深色主题");
  choose("workers");
  open("worker-node-alpha").click();
  await waitFor(()=>!q("#worker-node-alpha").hidden,"worker details not restored");
  const action=()=>q("#worker-node-alpha button.btn-danger");
  const confirm=window.confirm;
  let confirmation="";
  window.confirm=message=>{confirmation=message;return false};
  action().click();
  check(!stopRequests.length&&confirmation.includes("!18")&&confirmation.includes("e301c135"),"unsafe cancel");
  window.confirm=()=>true;
  action().click();
  window.confirm=confirm;
  await waitFor(()=>workers().textContent.includes("项目权限已变化")&&poolReads>=2&&action(),"missing 409 refresh");
  check(stopRequests.length===1&&stopRequests[0].method==="POST"&&stopRequests[0].stopKey===assignments[0].stopKey,"wrong stop request");
  runtimeResponses[poolPath].stale=true;
  workers().querySelector(".runtime-heading button").click();
  await waitFor(()=>workers().textContent.includes("已过期"),"missing stale state");
  check(!action()&&!workers().textContent.includes("canvas-kit")&&!workers().querySelector("details"),"stale data still operable");
  runtimeResponses[poolPath]={configured:false};
  workers().querySelector(".runtime-heading button").click();
  await waitFor(()=>workers().textContent.includes("此部署尚未配置 Worker 池")&&!workers().querySelector("table"),"previous action hid unavailable pool");
}
`;
