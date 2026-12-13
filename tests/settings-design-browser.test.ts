import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "vitest";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;

// Open Design review material only. These captures intentionally do not count
// towards the Phase 4 product comparisons, or exercise any real app endpoint.
const frames = [
  ["project", "page=project", "#row-agent"],
  ["project-codex", "page=project&open=route-codex", "#route-codex"],
  ["project-review", "page=project&open=mode", "#field-mode .chip"],
  ["group-collapsed", "page=group", "#row-agent"],
  ["group-route", "page=group&open=route-claude", "#route-claude"],
  ["prompt", "page=project&open=prompt", "#prompt-text"],
  ["profile", "page=project&open=profile", "#budget"],
  ["project-route", "page=project&open=route-claude", "#route-claude"],
  ["group", "page=group&open=codexModel", "#pref"],
  ["review", "page=group&open=mode", "#field-mode .chip"],
  ["ignore", "page=project&open=ignore", "#pattern-0"],
  ["skills", "page=group&open=skills&case=version", "#slot-skill"],
  ["slot-matrix", "page=project&jump=skills", "#row-binding-review"],
  ["skill-picker", "page=project&open=skills&slot=fix&skill=ui-lab:components", "#slot-skill"],
  ["extra", "page=project&open=skills&slot=extra", "#package-picker"],
  ["directory", "page=directory&open=search", "#repo"],
  ["directory-projects", "page=directory", "#scope-query"],
  ["system", "page=system", "#section-runners table"],
  ["worker", "page=system&jump=workers&detail=node-0", "button[data-action='stop:0']"],
  ["routes", "page=system&open=route-codex", "#route-codex"],
  ["routes-claude", "page=system&open=route-claude", "#route-claude"],
  ["admin-opened", "page=system&open=scope-review&jump=adminReview", "#verified-scope"],
  ["clear", "page=system&open=clear", "#modal[open]"],
  ["version", "page=system&jump=version&case=conflict", "#section-version button"],
  ["recording", "page=recording", "#shot"],
  ["recording-png", "page=recording&case=noVideo", "#shot"],
  ["zoom", "page=recording&open=zoom", "#modal[open] svg[role=img]"],
] as const;
const variants = [
  ["worker-stop", "page=system&jump=workers&detail=node-0&open=stop", "#modal[open]"],
  ["stale", "page=system&jump=workers&detail=node-0&case=stale", "#section-workers [role=alert], #section-workers .note"],
  ["private", "page=system&jump=workers&detail=node-0&case=private", "#section-workers .note"],
  ["readonly", "page=system&role=viewer", "#row-agent"],
  ["mapping", "page=system&open=mapping", "#mapping-0"],
  ["audit", "page=system&jump=registry", "#section-registry table"],
  ["variables", "page=system&open=variables", "#field-variables"],
  ["admin-review", "page=system&open=scope-review", "#admin-id"],
  ["injection", "page=group&open=skills&case=injection", "#trigger"],
  ["error", "page=group&open=mode&case=error", "#field-error"],
  ["busy", "page=project&open=prompt&case=saving", "#prompt-text:disabled"],
  ["unselected", "page=directory&case=empty", "#section-directory .empty"],
  ["directory-bound", "page=directory&kind=group&bound=yes", "#scope-query"],
  ["video", "page=recording&case=video", "#video-time"],
  ["unavailable", "page=recording&case=missing", "main .empty"],
  ["slot-readonly", "page=group&open=skills&role=viewer", "#package-picker:disabled"],
  ["slot-prefill", "page=project&open=skills&slot=fix&skill=ui-lab:tests", "#slot-skill"],
  ["slot-invalid", "page=group&open=skills&case=staleSkill", "#field-binding-review .note"],
  ["slot-empty", "page=project&open=skills&case=noPackages", "#field-binding-review .note"],
  ["slot-conflict", "page=project&open=skills&case=conflict", "#field-binding-review .note"],
  ["slot-unknown", "page=project&jump=skills&case=unknown", "#row-binding-fix"],
  ["resource", "page=recording&case=resources", ".resources"],
  ["video-error", "page=recording&case=videoError", ".record-stage .note"],
  ["missing-shot", "page=recording&case=staleImage", ".selected-shot .empty"],
] as const;

const interactions = String.raw`
  const require = (test, where) => { if (!test) throw Error(where) };
  const click = action => {
    const button = byAction(action);
    require(button && !button.disabled, action);
    button.focus();
    button.click();
  };
  for (const page of ["project","group"]) {
    reset({page});
    for (const id of ["agent","codexModel","route-codex","route-claude","mode","timing","resolve","ignore","binding-review"]) {
      click("open:"+id);
      require($$(".trigger[aria-expanded=true]").length===1 && !$("#field-"+id).hidden, "independent editor "+id);
    }
    click("cancel");
    require(document.activeElement===byAction("open:binding-review"), "return to skill binding");
    click("open:agent");
    click("cancel");
    require(document.activeElement===byAction("open:agent"), "return to Agent");
    click("open:mode");
    click("choice:关闭");
    click("open:timing");
    require(!$("#field-timing .chip:enabled"), "disabled timing");
  }
  reset({page:"project",open:"skills",slot:"fix",skill:"ui-lab:components"});
  const change=(selector,value)=>{
    const element=$(selector);element.value=value;
    element.dispatchEvent(new Event("change",{bubbles:true}));
  };
  require($("#slot-skill").value==="components" && !model.bindings.fix, "unsaved deep link");
  require(byAction("cancel").textContent==="撤销全部更改", "skill changes apply to the entire scope");
  change("#package-picker","doc-kit");
  require($("#slot-skill").value==="", "reset skill after package selection");
  require($("[data-action=save]").disabled, "incomplete skill must not clear the previous binding");
  change("#slot-skill","manual");
  require(!$("[data-action=save]").disabled, "explicit skill can be bound");
  click("save");
  require(model.bindings.fix==="doc-kit:manual" && model.bindings.review==="ui-lab:components", "save one role");
  click("open:binding-fix");
  click("revertSlot");
  click("save");
  require(!model.bindings.fix && $("#row-binding-fix").textContent.includes("群组"), "restore inherited method");
  click("open:binding-extra");
  click("preview:extra");
  require(modal.open && modal.textContent.includes("按需技能索引"), "locate extra skill index");
  $(".dialog-actions button").click();
  click("open:binding-review");
  $("#trigger").closest("details").open=true;
  change("#trigger","SLASH_REVIEW");
  click("preview:trigger");
  require(modal.textContent.includes("SLASH_REVIEW"), "preview trigger-specific instructions");
  change("#sample-trigger","MR_UPDATED_REVIEW");
  change("#sample-integration","--no-integration");
  require($("#sample-body").textContent.includes("MR_UPDATED_REVIEW") && $("#sample-body").textContent.includes("--no-integration"), "preview reassembles with both choices");
  $(".dialog-actions button").click();
  reset({page:"system",role:"viewer"});
  require(!$("#section-routes")&&!$("#section-workers")&&!$("#section-version"), "admin-only content");
  reset({page:"system",open:"route-codex"});
  require(method(assigned("claude"))==="GitHub Copilot" && method(assigned("opencode"))==="自定义 Provider", "unsupported provider combination");
  const dropdown=$("#route-codex");
  dropdown.focus();
  dropdown.value="";
  dropdown.dispatchEvent(new Event("change",{bubbles:true}));
  require(modal.open && document.activeElement.textContent==="取消" && modal.textContent.includes("archive-code"), "clear route confirmation");
  $(".dialog-actions button").click();
  require(document.activeElement===dropdown && dropdown.value==="studio-code", "cancel restores original");
  reset({page:"system",open:"clear"});
  click("detach:codex");
  require(!model.credentials.codex.length && model.credentials.claude.length && !model.deleted.length, "only one route");
  reset({page:"system",open:"clear",case:"shared"});
  require(!modal.open && $("#field-error").textContent.includes("共用"), "shared binding");
  reset({page:"system",open:"clear",case:"partial"});
  click("detach:codex");
  require($("#route-codex").value==="studio-code" && $("#field-error").textContent.includes("未解绑"), "partial clear");
  reset({page:"system",case:"stale",detail:"node-0"});
  require(!byAction("stop:0"), "stale snapshot");
  reset({page:"system",open:"scope-review"});
  click("readAdmin");
  require($("#verified-scope")?.textContent.includes("example/studio"), "opened group identity");
  change("#admin-id","example/other");
  require(!$("#verified-scope"), "stale group controls");
  reset({page:"directory"});
  require(!s.scanning && !model.scanned && byAction("scope:unnamed"), "directory must not start a scan");
  $("#bound-only").click();
  click("kind:群组");
  require(byAction("scope:group") && !byAction("scope:child") && !byAction("scope:project"), "bound groups only");
  click("seeConnected");
  require(!s.scanning && !model.scanned && document.activeElement===byAction("scan"), "open connected list without scanning");
  click("scan");
  require(s.scanning && !byAction("scan"), "one active scan");
  click("stopScan");
  require(!s.scanning && model.scanned && byAction("scan").textContent==="重新扫描已接入", "restart, no resume");
  click("scan");
  require(s.scanning && byAction("stopScan"), "fresh scan");
  reset({page:"recording",open:"overview"});
  click("locate");
  require(document.activeElement===$("#shot"), "located screenshot");
  click("zoom:2");
  $(".dialog-actions button").click();
  require(document.activeElement===$("#shot"), "back to thumbnail");
  require($$(".thumbnail").length===2 && $(".resources").open && $$(".line-track button").length===4, "retain timeline, shots and test resources");
  const clip=$("#video-time");
  await Promise.race([
    clip.readyState>0 || new Promise(r=>clip.addEventListener("loadedmetadata",r,{once:true})),
    new Promise((_,reject)=>setTimeout(()=>reject(Error("video metadata")),1800))
  ]);
  require(clip.duration>=23 && clip.duration<=25 && clip.controls, "playable demo video");
  click("op:1");
  require($("#shot").getAttribute("aria-label").includes("2"), "select earlier screenshot");
  click("session:1");
  require(!$("#video-time") && $$(".record-step").length===2, "switch recording sessions");
  reset({page:"recording",case:"noVideo"});
  require(!$("#video-time") && $$(".record-step").length===4 && $$(".thumbnail").length===2, "ordered list without clip");
  reset({page:"recording",case:"mismatch",open:"overview"});
  require(!byAction("locate") && byAction("recording"), "unmatched snapshot");
  for(const key of Object.keys(fixtures))delete fixtures[key];
`;

const layout = String.raw`
  if (window.visualErrors.length) throw Error(window.visualErrors.join("\n"));
  const main=$("main");
  if (main.scrollWidth>main.clientWidth+1 || document.body.scrollWidth>innerWidth) throw Error("horizontal overflow");
  const rect=el=>el.getBoundingClientRect();
  if(Math.abs(rect($(".topbar")).top)>1 || window.scrollY || rect(main).bottom>innerHeight+1) throw Error("outer shell scrolled");
  if($(".rail") && rect($(".rail")).top < rect(main).top-1) throw Error("section navigation left the viewport");
  const focus=$(target);
  if (!focus || rect(focus).height<1 || rect(focus).bottom<0 || rect(focus).top>innerHeight) throw Error("missing "+target);
  if ($$(".trigger[aria-expanded=true]").length>1) throw Error("multiple editors");
  const widths=$$(".surface").map(el=>rect(el).width);
  if(widths.length && Math.max(...widths)-Math.min(...widths)>1) throw Error("uneven panels");
  const buttons=$$(".btn").filter(el=>el.getClientRects().length);
  for (const button of buttons) {
    const style=getComputedStyle(button);
    if(rect(button).height<32 || parseFloat(style.paddingLeft)<12 || parseFloat(style.paddingRight)<12)
      throw Error("tight action "+button.textContent);
    const box=button.closest(".surface, dialog");
    if(box && (rect(button).left-rect(box).left<8 || rect(box).right-rect(button).right<8))
      throw Error("tight edge "+button.textContent);
    const prev=button.previousElementSibling;
    if(prev && prev.matches(".btn") && Math.abs(rect(prev).top-rect(button).top)<1 && rect(button).left-rect(prev).right<7.9)
      throw Error("tight pair "+button.textContent);
  }
  const copy=byAction("copyAll");
  if(copy && Math.abs(rect(copy).top+rect(copy).height/2-rect($("#title-version")).top-rect($("#title-version")).height/2)>1)
    throw Error("copy action is not on version heading");
  return { measurements: { width: innerWidth, height: innerHeight, actionCount: buttons.length,
    firstPanel: widths[0]||0, topbarTop: rect($(".topbar")).top, paneTop: rect(main).top,
    targetTop: rect(focus).top, targetHeight: rect(focus).height } };
`;

it.skipIf(!chrome || !process.env.CONSOLE_VISUAL_ARTIFACTS)("renders desktop Open Design settings reference states without a live account", async () => {
  const source = await readFile("docs/design/settings-desktop/console.html", "utf8");
  const page = source.replace("<script>", `<script>window.visualErrors=[];window.addEventListener("error",e=>visualErrors.push(e.message+" on "+e.lineno));</script><script>`);
  const profile = await mkdtemp(join(tmpdir(), "settings-design-"));
  let complete!: () => void;
  const ready = new Promise<void>(resolve => { complete = resolve; });
  const server = createServer((request, response) => {
    if (request.url !== "/") return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page, complete);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback address");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", ...consoleVisualChromeArgs,
    "--window-size=1440,900", `--user-data-dir=${profile}`, origin], { stdio: "ignore" });
  const exit = once(child, "exit");
  try {
    await Promise.race([ready, exit.then(() => { throw new Error("Browser exited before fixture loaded"); })]);
    const failures: string[] = [];
    for (const theme of ["light", "dark"]) {
      for (const [name, args, selector] of theme === "light" ? [...frames, ...variants] : frames) {
        const check = `(async()=>{
          try {
            if (window.visualErrors.length) throw Error(window.visualErrors.join("\\n"));
            ${name === "missing-shot" ? interactions : ""}
            const target=${JSON.stringify(selector)};
            reset({...Object.fromEntries(new URLSearchParams(${JSON.stringify(args)})),theme:${JSON.stringify(theme)}});
            ${name === "admin-opened" ? 'handle("readAdmin");jump("adminReview");' : ""}
            await document.fonts.ready;
            await new Promise(r => requestAnimationFrame(()=>requestAnimationFrame(r)));
            ${layout}
          }catch(e){return String(e.stack || e)}
        })()`;
        const wide = name === "system" && theme === "dark";
        try {
          await captureConsoleVisual(profile, origin, "settings-design", `${name}-${theme}.png`, undefined, {
            width: wide ? 1920 : 1440, height: wide ? 1080 : 900, check,
          });
        } catch (error) {
          failures.push(`${name}-${theme}: ${String(error)}`);
        }
      }
    }
    if (failures.length) throw new Error(failures.join("\n"));
  } finally {
    child.kill();
    await exit;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}, 120_000);
