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
const versionPath="/api/system/version-info", adminPath="/api/admin/credentials";
const versionInfo={
  server:{commit:"ab4c".repeat(10),builtAt:"2026-12-02T05:00:00.000Z",node:"22.16.0",startedAt:"2026-12-02T05:05:00.000Z"},
  backend:"docker",database:{appliedCount:34,latestApplied:"20261201_sample",latestBundled:"20261202_sample"},
  runners:runners.map(({id,image,version})=>({agent:id,image,imageId:image.split("@")[1],cliVersion:version})),
  codegraph:"0.9.0",gitlab:{version:"18.2",revision:"aabbcc"}
};
const inventory=[
  {label:"studio-code",agent:"codex",method:"apikey",systemBound:true,verifiedOk:true},
  {label:"archive-code",agent:"claude",method:"oauth",disabledReason:"expired",disabledReasonText:"需要重新登录"},
  {label:"team-provider",method:"openai_responses",verifiedOk:false,verificationText:"未能确认上游是否接受凭证"},
  {label:"studio-copilot",method:"copilot"},
  {label:"studio-open",method:"openai_chat"},{label:"personal-code",agent:"codex",method:"apikey"},
  {label:"model-lab",method:"anthropic_messages"}
].map((entry,i)=>({...entry,id:"demo-"+i,ownerGitlabUserId:i%2?31:42,ownerUsername:i%2?"sample":"alice",updatedAt:observedAt,createdAt:observedAt}));
const reviewPath="/api/system/review-view", groupPath="/api/groups/example%2Fstudio/review-view";
const projectPath="/api/projects/103/review-view", scopeRequests=[];
const effective={enabled:true,source:{layer:"system",mode:"default_on"}};
const timing={timing:"on_open",source:{layer:"system"}};
const scopeReview={deploymentEnabled:true,systemMode:"default_on",mode:"inherit",effective,inherited:effective,
  actingAsSystemManager:true,timing:"inherit",effectiveTiming:timing,inheritedTiming:timing,lock:null};
const runtimeResponses={
  "/api/system/review-visual-verification":{mode:false,readOnly:!manager,effective:{enabled:false,source:{layer:"system",mode:"default_off"}},
    effectiveRules:{all:false,promptKeywords:[],mrKeywords:[],mrLabels:[],issueLabels:[]}},
  "/api/system/review-auto-resolve":{scope:"system",readOnly:!manager,mode:"default_on",systemMode:"default_on",
    effective,lock:null,updatedAt:null,updatedByUserId:null},
  [reviewPath+"/ignore-rules"]:{scope:{layer:"system"},readOnly:!manager,rules:[],inherited:[],effective:[],
    updatedAt:null,updatedByUserId:null},
  [reviewPath]:{scope:"system",readOnly:!manager,mode:"default_on",systemMode:"default_on",effective,
    timing:"on_open",deploymentEnabled:true,lock:null},
  [groupPath]:{...scopeReview,scope:"group",groupPath:"example/studio"},
  [projectPath]:{...scopeReview,scope:"project",projectId:103,operatorDisabled:true,lock:"operator",
    effective:{enabled:false,source:{layer:"operator"}}},
  [projectPath+"/usage"]:{view:{taskCount:0}},
  [versionPath]:versionInfo,[adminPath]:{credentials:inventory},"/api/credentials/demo-0/audit":{events:[]},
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
let releaseRoutes;
const routesReady = new Promise(resolve => { releaseRoutes=resolve; });
const routeBindings = [[0,"codex"],[3,"claude"],[4,"opencode"],[1,"claude"]].map(([index,runnerAgent]) => ({
  ...inventory[index], runnerAgent, credentialId:inventory[index].id, id:"route-"+runnerAgent+"-"+index,
  targetKind:"system", boundAt:observedAt, effective:index!==1, revision:"demo-revision-"+index
}));
const adminRequests=[];
const stopRequests=[];
function runtimeResponse(path,options,url){
  if(path===groupPath || path===projectPath){
    scopeRequests.push([options?.method||"GET",path,url.searchParams.get("path")]);
    if(options?.method==="PUT"){
      check(path===groupPath && JSON.parse(options.body).mode==="off","scope change targeted the wrong setting");
      return Response.json({...runtimeResponses[path],mode:"off",effective:{enabled:false,source:{layer:"group",groupPath:"example/studio"}}});
    }
  }
  if(path===versionPath||path.startsWith(adminPath))adminRequests.push(options?.method||"GET");
  if(path==="/api/system/credential-bindings"){
    adminRequests.push(options?.method||"GET");
    return (lifecycle?Promise.resolve():routesReady).then(()=>Response.json({bindings:routeBindings,canUnbindOthers:true}));
  }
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
  await waitFor(()=>q('#system-review [data-testid="review-view-effective"]'),"review permissions unresolved");
  if(!manager){
    check(!q("#system-override")&&!q('[aria-controls=system-override]')&&!scopeRequests.length,"read-only override leaked");
    check(!workers()&&!poolReads&&!q("#system-routes")&&!q("#system-variables")&&!q("#system-version")&&!q("#system-registry")&&!adminRequests.length,"leaked management controls");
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
  open("runner-codex").click();
  await waitFor(()=>q("#runner-codex code")?.textContent===runners[0].image,"full image was lost");
  open("runner-claude").click();
  await waitFor(()=>q("#runner-codex").hidden&&!q("#runner-claude").hidden,"simultaneous details");
  q("#runner-claude .runtime-line .btn:last-child").click();
  check(document.activeElement===q("#system-routes"),"runner link lost focus");
  checkPosition(q("#system-routes"));
  check(!q("#system-routes select"),"credential selector opened before the response");
  const checkRoute=async (agent,value)=>{
    const field=()=>q('#system-routes [data-testid="runner-credential-'+agent+'"]');
    await waitFor(()=>field()&&document.activeElement===field(),"route did not focus "+agent);
    check(field().value==="binding:route-"+agent+"-"+value&&q("#system-routes [value='']").disabled===false,"lost binding or clear action");
    check(q(".system-rail [aria-current=location]").getAttribute("aria-controls")==="system-routes"&&
      document.querySelectorAll("#system-routes details[open]").length===1,"incorrect active section or multiple open routes");
    checkPosition(q("#system-routes"));
  };
  releaseRoutes();
  await checkRoute("claude",3);
  choose("runners");
  q("#runner-claude .runtime-line .btn:last-child").click();
  await checkRoute("claude",3);
  await capture("routes-dark");
  q("#system-routes details[open] summary").click();
  await waitFor(()=>!q("#system-routes details[open]"),"route did not collapse after inspection");
  open("runner-claude").click();
  await waitFor(()=>q("#runner-claude").hidden,"runner details still open");
  choose("runners");
  document.activeElement?.blur();
  q(".view-scroll").scrollTop=0;
  await capture("system-dark");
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
  open("runner-codex").click();
  await waitFor(()=>!q("#runner-codex").hidden,"Codex details did not reopen");
  q("#runner-codex .runtime-line .btn:last-child").click();
  await checkRoute("codex",0);
  await capture("routes-light");
  choose("variables");
  const variables=q("#system-variables details");
  check(!variables.open,"variables opened by default");
  variables.querySelector("summary").click();
  check(variables.open&&variables.querySelectorAll("code").length===5&&variables.textContent.includes("@alice"),"variable names or account missing");
  check([...variables.querySelectorAll("dd")].slice(0,5).every(node=>node.textContent==="由部署环境注入"),"unexpected variable contents");
  await capture("variables-light");
  variables.querySelector("summary").click();
  choose("version");
  const copy=q('[data-testid="version-info-copy"]'), info=q("#system-version");
  await waitFor(()=>!copy.disabled,"version did not resolve");
  check(info.querySelectorAll("h4").length===3&&info.textContent.includes("默认运行后端")&&info.textContent.includes("前后端版本不一致")&&
    info.textContent.includes("有迁移未应用")&&info.textContent.includes("任务详情"),"missing deployment diagnostics");
  await capture("version-light");
  choose("registry");
  const bound=q('[data-testid="admin-cred-demo-0"]');
  check(bound.textContent.includes("系统兜底")&&bound.textContent.includes("@alice")&&q("#system-registry table").textContent.includes("需要重新登录"),"admin metadata missing");
  await capture("registry-light");
  bound.querySelector('[data-testid="admin-cred-audit-demo-0"]').click();
  await waitFor(()=>q('[data-testid="cred-audit-empty"]'),"history unavailable");
  q(".cred-audit-drawer .auth-confirm-foot button").click();
  await waitFor(()=>!q(".cred-audit-drawer"),"history remained open");
  bound.querySelector(".btn-danger").click();
  await waitFor(()=>q(".auth-confirm[open]"),"delete did not require confirmation");
  const cancelDelete=q(".admin-creds .auth-confirm-foot button");
  check(document.activeElement===cancelDelete&&q(".auth-confirm").textContent.includes("未单独绑定凭证的项目"),"unsafe default or missing impact");
  await capture("registry-confirm-light");
  cancelDelete.click();
  await waitFor(()=>!q(".admin-creds .auth-confirm"),"delete dialog did not close after cancel");
  check(bound.isConnected&&adminRequests.every(method=>method==="GET"),"cancel performed a write");
  choose("override");
  const admin=q("#system-override"), panel=admin.querySelector("details"), summary=admin.querySelector("summary");
  const field=label=>admin.querySelector('input[aria-label="'+label+'"]');
  const edit=(label,value)=>{
    const control=field(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(control,value);
    control.dispatchEvent(new Event("input",{bubbles:true}));
  };
  const submitScope=()=>admin.querySelector("[type=submit]").click();
  const decision=()=>admin.querySelector('[data-testid="review-view-effective"]');
  check(document.activeElement===admin&&!panel.open,"admin scope must start collapsed");
  summary.focus();
  summary.click();
  await waitFor(()=>document.activeElement===field("群组路径"),"missing group path focus");
  check(!scopeRequests.length,"opening scope editor made a request");
  edit("群组路径","example/studio");
  submitScope();
  await waitFor(()=>decision()&&admin.querySelector('[data-testid="review-view-timing-effective"]'),"missing group values");
  check(summary.textContent.includes("example/studio")&&admin.textContent.includes("记入审计"),"group identity or audit missing");
  checkPosition(admin);
  await waitFor(()=>q('#system-review [data-testid="review-auto-resolve-effective"]')&&
    q("#system-ignore")?.textContent.includes("文件匹配"),"incomplete review settings around the scope editor");
  // Opening the initially collapsed last section extends the page. Keep the
  // original navigation assertion above, then frame the full editor via its rail.
  choose("override");
  checkPosition(admin);
  await capture("override-light");
  await toggleTheme("dark","切换到深色主题");
  await capture("override-dark");
  admin.querySelector('[aria-label="审查视图"] [data-mode=off]').click();
  await waitFor(()=>admin.querySelector('[data-mode=off][aria-checked=true]'),"group update lost");
  admin.querySelector('[data-mode=project]').click();
  await waitFor(()=>field("项目 ID")&&!decision(),"stale scope controls");
  edit("项目 ID","0");
  submitScope();
  await waitFor(()=>admin.textContent.includes("请输入项目的数字 ID"),"invalid project accepted");
  edit("项目 ID","103");
  edit("项目路径（可选）","example/studio/docs");
  submitScope();
  await waitFor(()=>decision()&&admin.querySelector('[data-testid="review-view-usage"]'),"missing project value or usage");
  check(summary.textContent.includes("#103")&&admin.textContent.includes("运维已在")&&
    !admin.querySelector('[data-testid="review-view-setting"] [role=radio]:enabled'),"project lock lost");
  edit("项目路径（可选）","example/other/docs");
  await waitFor(()=>!decision()&&!summary.textContent.includes("#103"),"project path still targets old project");
  keyEscape(field("项目 ID"));
  check(!panel.open&&document.activeElement===summary,"admin editor escape lost focus");
  check(JSON.stringify(scopeRequests)===JSON.stringify([["GET",groupPath,null],["PUT",groupPath,null],
    ["GET",projectPath,"example/studio/docs"]]),"unexpected scope reads or writes: "+JSON.stringify(scopeRequests));
  choose("version");
  await capture("version-dark");
  const image=info.querySelector("details");
  image.querySelector("summary").click();
  const first=versionInfo.runners[0];
  check(image.open&&image.querySelector(":scope > code").textContent===first.image+"（本机 "+first.imageId+"）","incomplete local image");
  await capture("version-expanded-dark");
  const exec=document.execCommand;
  let copied="";
  try {
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{copied=text;}}});
    document.execCommand=()=>false;
    copy.click();
    await waitFor(()=>info.querySelector('[role="status"]').textContent==="已复制全部","copy success was not announced");
    check([versionInfo.server.commit,"feed".repeat(10),versionInfo.server.builtAt,versionInfo.server.startedAt,
      "运行后端: Docker","20261202_sample",...versionInfo.runners.map(r=>r.image+"（本机 "+r.imageId+"）"),"CodeGraph: 0.9.0","GitLab: 18.2（aabbcc）"].every(value=>copied.includes(value)),
      "incomplete version text");
    navigator.clipboard.writeText=async()=>{throw Error("declined")};
    copy.click();
    await waitFor(()=>info.querySelector("textarea")?.value===copied,"manual copy lost full diagnostics");
  } finally {
    delete navigator.clipboard;
    document.execCommand=exec;
  }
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
