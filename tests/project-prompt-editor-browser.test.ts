import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { DEFAULT_PROFILE_SETTINGS } from "@ci-agent/shared";
import { ProjectSettingsFields } from "./src/components/GroupEditor.tsx";
import { SettingsCard } from "./src/views/profile/ProjectProfileView.tsx";
import { BackfillSection } from "./src/views/profile/ProfileBackfill.tsx";
import { ProjectTestEgressOrigins } from "./src/components/ProjectTestEgressOrigins.tsx";
import { ProjectEnvironmentVariables } from "./src/components/ProjectEnvironmentVariables.tsx";
import { ProjectPromptSettingSection } from "./src/components/ProjectPromptSettingSection.tsx";

const root = createRoot(document.querySelector("#fixture"));
const network = window.fetch.bind(window);
const initial = "请检查权限校验与错误处理。\n优先复用项目已有组件。";
const updated = "请检查权限校验与错误处理。\n追加测试说明和边界条件。";
let prompt = initial;
let writes = 0, failRead = true, failSave = true, resolveWrite;
let profileSettings = { ...DEFAULT_PROFILE_SETTINGS, injectTokenBudget: 2300, injectMaxRules: 12, citeFooter: false };
let profilePatch;
function render(projectId) {
  const profile = { settings: profileSettings, role: projectId === "7" ? "maintainer" : "reporter" };
  const putSettings = settings => { profileSettings = settings; render(projectId); };
  root.render(<MemoryRouter><ProjectSettingsFields key={projectId}>
    <ProjectPromptSettingSection projectId={projectId} />
    <SettingsCard context={{ profile, projectId, putSettings }} />
  </ProjectSettingsFields></MemoryRouter>);
}
window.fetch = async (input, options) => {
  const path = new URL(input, location.origin).pathname;
  if (!path.startsWith("/api/projects/")) return network(input, options);
  if (path === "/api/projects/7/profile/settings" && options?.method === "PUT") {
    profilePatch = JSON.parse(options.body);
    return Response.json({ ...profileSettings, ...profilePatch });
  }
  if (failRead) { failRead = false; return Response.json({}, { status: 503 }); }
  if (options?.method === "PUT") {
    if (failSave) { failSave = false; return Response.json({}, { status: 503 }); }
    if (!writes) await new Promise(resolve => { resolveWrite = resolve; });
    prompt = JSON.parse(options.body).prompt;
    writes++;
  }
  return Response.json({ prompt, canEdit: path === "/api/projects/7/prompt" });
};
const query = selector => document.querySelector(selector);
const button = name => [...document.querySelectorAll("button")].find(item => item.textContent.trim() === name);
const input = () => query("textarea");
const preview = () => query(".project-prompt-setting summary strong");
const summary = () => query(".project-prompt-setting summary");
const profileRow = () => query(".pp-settings summary");
const budget = () => query(".pp-settings input");
function checkInset(button) {
  const { left, right, bottom, height } = button.getBoundingClientRect();
  const box = button.closest(".project-setting-body").getBoundingClientRect();
  if (height < 32 || left - box.left < 16 || box.right - right < 16 || box.bottom - bottom < 12 ||
      parseFloat(getComputedStyle(button).paddingInlineStart) < 12) throw new Error("Missing action inset");
}
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + (query(".project-egress")?.textContent?.slice(-220) ?? document.body.textContent.slice(0, 160)));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
function change(value) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
}
async function checkBackfill(setValue) {
  const path = "/api/projects/7/profile/backfill";
  const submitted = [];
  let release, backfill;
  window.fetch = async (url, options) => {
    const body = options?.body && JSON.parse(options.body);
    if (url === path + "/estimate") {
      if (!!body.extend !== !!backfill) throw new Error("Wrong estimate mode");
      const from = body.rangeFrom;
      if (from?.startsWith("2023")) return Response.json({ error: "估算失败" }, { status: 503 });
      if (from === "2024-01-01T00:00:00.000Z") await new Promise(resolve => { release = resolve; });
      return Response.json({
        requestedRangeFrom: from, rangeFrom: from ?? "2020-01-01T00:00:00.000Z",
        rangeTo: backfill?.rangeFrom ?? (from ? "2026-09-01T00:00:01.000Z" : "2026-09-01T00:00:00.000Z"),
        total: 2, reviewed: 1, withNotes: 1, empty: 0, estimatedBatches: 1, perMergeRequestTokens: 500,
        estimatedTokens: { low: 200, high: 700 }, maxBudget: 2000000,
        existingTokensUsed: backfill?.tokensUsed, existingTokenBudget: backfill?.tokenBudget,
        suggestedBudget: from?.startsWith("2022") ? 300000 : 200000,
      });
    }
    if (body) {
      submitted.push({ url, ...body });
      backfill = { status: "completed", rangeFrom: body.rangeFrom, rangeTo: "2026-09-01T00:00:01.000Z",
        cursorIndex: 2, total: 2, tokensUsed: 1000, tokenBudget: body.tokenBudget, batches: 1, skippedIids: [] };
    }
    return Response.json({ projectId: 7, role: "maintainer", maxBudget: 2000000, backfill });
  };
  root.render(<MemoryRouter><BackfillSection context={{ projectId: "7" }} /></MemoryRouter>);
  await waitFor(() => button("回填全部历史评审"), "Missing backfill action");
  button("回填全部历史评审").click();
  await waitFor(() => button("最近 1 年"), "Missing initial estimate");
  button("最近 1 年").click();
  await waitFor(() => button("最近 1 年").classList.contains("on") && !button("开始回填").disabled, "Year estimate not ready");
  button("开始回填").click();
  await waitFor(() => button("扩展更早历史") && !query("dialog"), "Cannot extend completed backfill");
  if (submitted[0].url !== path || submitted[0].rangeFrom !== "2025-09-01T00:00:00.000Z")
    throw new Error("Submitted date drifted with the estimate upper bound");

  const date = () => query("dialog input[type=date]");
  const start = () => button("开始扩展回填");
  const finishPending = async () => {
    release();
    release = undefined;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  };
  const openCustom = async () => {
    button("扩展更早历史").click();
    await waitFor(() => button("自定义日期"), "Missing extension estimate");
    button("自定义日期").click();
    await waitFor(() => date() && !start().disabled, "Custom estimate not ready");
  };
  await openCustom();
  setValue(date(), "");
  await waitFor(() => start().disabled, "Empty date enabled full history");
  setValue(date(), "2023-01-01");
  await waitFor(() => query("dialog").textContent.includes("估算失败") && start().disabled, "Failed estimate enabled extension");
  setValue(date(), "2024-01-01");
  await waitFor(() => release && start().disabled, "Pending estimate enabled extension");
  button("取消").click();
  await waitFor(() => !query("dialog"), "Cancel did not dismiss estimate");
  await finishPending();
  if (query("dialog") || submitted.length !== 1) throw new Error("Cancelled estimate reopened or submitted");
  await openCustom();
  setValue(date(), "2024-01-01");
  await waitFor(() => release && start().disabled, "Missing pending extension estimate");
  setValue(date(), "2022-01-01");
  await waitFor(() => !start().disabled && query("dialog input[type=number]").value === "301000", "Newest estimate not used");
  await finishPending();
  start().click();
  await waitFor(() => submitted.length === 2 && !query("dialog"), "Latest successful estimate was lost");
  if (submitted[1].url !== path + "/extend" || submitted[1].rangeFrom !== "2022-01-01T00:00:00.000Z" || submitted[1].tokenBudget !== 301000)
    throw new Error("Late estimate replaced the extension range or budget");
}
async function capture(name, narrow = false) {
  const response = await network("/capture/" + name + ".png", {
    method: "POST", body: JSON.stringify({ ...(narrow ? { width: 390, height: 844 } : { width: 1440, height: 900 }),
      scrollTo: ".project-prompt-setting" }),
  });
  if (!response.ok) throw new Error(await response.text());
}
try {
  render("7");
  await waitFor(() => query('[role="alert"]') && button("重试"), "Missing Prompt retry");
  button("重试").click();
  await waitFor(() => preview()?.textContent === initial && summary() && !input(), "The saved Prompt did not open as a summary");
  await capture("desktop-summary");
  await capture("narrow-summary", true);
  summary().click();
  await waitFor(() => input()?.value === initial && document.activeElement === input(), "Edit did not open or focus");
  const clear = button("清空内容").getBoundingClientRect();
  const cancel = button("取消").getBoundingClientRect();
  const save = button("保存").getBoundingClientRect();
  if (!(clear.left < cancel.left && cancel.right <= save.left) || input().rows !== 6) {
    throw new Error("The project Prompt editor action layout regressed");
  }
  checkInset(button("清空内容"));
  checkInset(button("保存"));
  await capture("desktop-edit");
  document.documentElement.dataset.theme = "light";
  await capture("desktop-edit-light");
  await capture("narrow-edit", true);
  change("未保存的编辑");
  button("取消").click();
  await waitFor(() => !input() && preview()?.textContent === initial && summary() === document.activeElement,
    "Cancel did not restore the saved summary");
  if (writes !== 0) throw new Error("Cancel wrote to the server");
  await capture("desktop-cancel");
  await capture("narrow-cancel", true);
  summary().click();
  await waitFor(input, "The editor did not reopen");
  change(updated);
  await waitFor(() => !button("保存").disabled, "Changing the Prompt did not enable save");
  button("保存").click();
  await waitFor(() => input()?.value === updated && query('[role="alert"]') && !button("保存").disabled,
    "Failed save lost the draft or prevented retry");
  window.confirm = () => false;
  profileRow().click();
  if (budget() || input()?.value !== updated) throw new Error("Discarded dirty Prompt");
  button("保存").click();
  await waitFor(() => resolveWrite && input()?.readOnly && button("取消").disabled, "Busy Prompt did not lock");
  window.confirm = () => true;
  profileRow().click();
  await new Promise(requestAnimationFrame);
  if (budget() || !input()) throw new Error("Switched away during save");
  resolveWrite();
  await waitFor(() => !input() && preview()?.textContent === updated && summary() === document.activeElement &&
    query('[role="status"]')?.textContent.includes("已保存"), "Save did not return to the new summary");
  await capture("desktop-save");
  await capture("narrow-save", true);
  summary().click();
  await waitFor(input, "The editor did not open to clear");
  button("清空内容").click();
  await waitFor(() => input().value === "" && !button("保存").disabled, "Clear did not empty the draft");
  button("保存").click();
  await waitFor(() => !input() && preview()?.textContent === "未配置", "Clearing did not persist");

  profileRow().click();
  await waitFor(() => budget()?.value === "2300" && document.activeElement === budget(), "Profile did not open");
  if (query(".pp-settings a")?.getAttribute("href") !== "/profile/7/harvest") throw new Error("Lost harvest link");
  button("恢复默认").click();
  await waitFor(() => budget().value === "1500" && !button("保存设置").disabled, "Defaults did not update draft");
  checkInset(button("恢复默认"));
  checkInset(button("保存设置"));
  await capture("profile-light");
  document.documentElement.dataset.theme = "dark";
  await capture("profile-dark");
  summary().click();
  await waitFor(() => input() && !budget(), "Confirmed switch did not open Prompt");
  profileRow().click();
  await waitFor(() => budget()?.value === "2300" && !input() && button("保存设置").disabled, "Profile draft persisted after discard");
  button("恢复默认").click();
  await waitFor(() => !button("保存设置").disabled, "Defaults did not reset");
  button("保存设置").click();
  await waitFor(() => !budget() && profileRow() === document.activeElement && profileRow().textContent.includes("1500 token"),
    "Profile did not return to summary");
  if (JSON.stringify(profilePatch) !== JSON.stringify({ injectTokenBudget: 1500, injectMaxRules: 20, citeFooter: true }))
    throw new Error("Wrong profile patch");

  prompt = initial;
  render("8");
  await waitFor(() => preview()?.textContent === initial && !button("保存") && !input(), "Read-only access rendered an editor");
  profileRow().click();
  await waitFor(() => budget()?.disabled && !button("保存设置"), "Reporter could edit profile");
  summary().click();
  await waitFor(() => query(".project-prompt-value")?.textContent === initial && !input() && !button("保存"),
    "Read-only Prompt could not show the full value");
  await capture("desktop-read-only");
  await capture("narrow-read-only", true);
  const variables = new Set(["SCENARIO", "A".repeat(64)]);
  const secret = "only-synthetic-value";
  const multiline = secret + String.fromCharCode(13, 10) + "second-line" + String.fromCharCode(10) + "third-line";
  let forbidden = false, readVariables = 0, variableWrites = [];
  window.fetch = async (input, options) => {
    const path = new URL(input, location.origin).pathname;
    if (!path.startsWith("/api/projects/7/environment-variables")) throw new Error("Wrong scope");
    if (forbidden) return Response.json({ error: secret }, { status: 403 });
    if (path.endsWith("/STALE")) return Response.json({ error: secret }, { status: 412 });
    if (!options?.method || options.method === "GET") {
      readVariables++;
      return Response.json({ names: [...variables] });
    }
    const name = path.split("/").at(-1);
    variableWrites.push([options.method, name]);
    if (options.method === "PUT") {
      const conditional = variableWrites.length === 1 ? "if-none-match" : "if-match";
      if (new Headers(options.headers).get(conditional) !== "*") throw new Error("Missing precondition");
      const body = JSON.parse(options.body);
      if (Object.keys(body).join() !== "value" || body.value !== (variableWrites.length === 1 ? multiline : "")) {
        throw new Error("Wrong mutation shape");
      }
      variables.add(name);
    } else if (options.method === "DELETE" && !options.body) variables.delete(name);
    else throw new Error("Unexpected request");
    return new Response(null, { status: 204 });
  };
  const renderVariables = (projectId, canManage) => root.render(<ProjectSettingsFields key={projectId}>
    <ProjectEnvironmentVariables key={projectId} projectId={projectId} canManage={canManage} />
  </ProjectSettingsFields>);
  const secretField = () => query('.project-env input[type=password]');
  const nameField = () => query('.project-env input[type=text]');
  const edit = (name, action) => query('button[aria-label="' + action + ' ' + name + '"]');
  const setValue = (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const envShot = async (name, width) => {
    const result = await network("/capture/env-" + name + ".png", {
      method: "POST", body: JSON.stringify({ width, height: 900, scrollTo: ".project-env",
        check: 'Array.from(document.querySelectorAll(".project-env, .project-env button, .project-env input")).every(e=>e.getBoundingClientRect().left>=0 && e.getBoundingClientRect().right<=innerWidth && e.scrollWidth<=e.clientWidth+1)' }),
    });
    if (!result.ok) throw new Error(await result.text());
  };
  renderVariables("8", false);
  await waitFor(()=>query(".project-env")?.textContent.includes("Maintainer"), "Missing access notice");
  if (readVariables || button("添加变量")) throw new Error("List visible without permission");
  renderVariables("7", true);
  await waitFor(()=>edit("SCENARIO","替换"), "Variable list not ready");
  button("添加变量").click();
  await waitFor(()=>nameField() && document.activeElement===nameField(), "Variable name missing");
  setValue(nameField(),"SCENARIO");
  setValue(secretField(),secret);
  await waitFor(()=>!button("保存").disabled,"Cannot add");
  button("保存").click();
  await waitFor(()=>query('[role="alert"]')?.textContent.includes("已存在"),"Duplicate was not blocked");
  if(variableWrites.length) throw new Error("Silent replacement");
  setValue(nameField(),"STALE");
  await waitFor(()=>!button("保存").disabled,"Cannot recheck");
  button("保存").click();
  await waitFor(()=>query('[role="alert"]')?.textContent.includes("刷新"),"Missing conflict");
  if (document.body.textContent.includes(secret) || !secretField()?.value) throw new Error("Conflict lost the private draft or leaked it");
  setValue(nameField(),"SYNTHETIC");
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", multiline);
  secretField().dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles:true, cancelable:true }));
  await waitFor(()=>secretField().readOnly && button("重新输入"), "Lost multiline paste");
  await waitFor(()=>!button("保存").disabled,"Cannot recover from duplicate");
  button("保存").click();
  await waitFor(()=>edit("SYNTHETIC","替换")&&!secretField(), "Add did not settle");
  if(document.body.innerHTML.includes(secret)) throw new Error("Value reflected");
  document.documentElement.dataset.theme="light";
  await envShot("light", 1440);
  edit("SYNTHETIC","替换").click();
  await waitFor(()=>secretField() && document.activeElement===secretField(), "Replacement field missing");
  if(secretField().value) throw new Error("Replacement prefilled");
  document.documentElement.dataset.theme="dark";
  await envShot("dark", 390);
  query(".project-env input[type=checkbox]").click();
  await waitFor(()=>secretField().disabled, "Empty value must be explicit");
  button("保存新值").click();
  await waitFor(()=>!secretField()&&edit("SYNTHETIC","删除"), "Replace did not settle");
  edit("SYNTHETIC","删除").click();
  await waitFor(()=>button("确认删除"),"Missing confirmation");
  button("取消").click();
  await waitFor(()=>!button("确认删除") && document.activeElement===edit("SYNTHETIC","删除"), "Cancel did not restore focus");
  edit("SYNTHETIC","删除").click();
  await waitFor(()=>button("确认删除"),"Cannot reopen confirmation");
  button("确认删除").click();
  await waitFor(()=>!edit("SYNTHETIC","删除")&&edit("SCENARIO","替换"),"Delete did not settle");
  if(JSON.stringify(variableWrites)!==JSON.stringify(["PUT","PUT","DELETE"].map(method=>[method,"SYNTHETIC"]))) throw new Error("Unexpected variable writes");
  edit("SCENARIO","替换").click();
  await waitFor(()=>secretField(),"Missing edit");
  forbidden=true;
  setValue(secretField(),secret);
  await waitFor(()=>!button("保存新值").disabled,"Edit not ready");
  button("保存新值").click();
  await waitFor(()=>!secretField()&&!edit("SCENARIO","替换")&&!button("添加变量"),"Revocation left names or draft");
  if(document.body.innerHTML.includes(secret)) throw new Error("Reflected error");
  const address = "https://*.example.test:8443";
  let origins = [address], stale = false, canWrite = false, reads = 0, changes = 0, denied = false;
  window.fetch = async (url, options) => {
    if (url !== "/api/projects/7/test-egress-origins" || options.cache !== "no-store") throw new Error("Wrong project or cache");
    if (options.method === "PUT") {
      const body = JSON.parse(options.body);
      changes++;
      if (body.origins.includes("http://127.0.0.1:8080")) return Response.json({}, { status: 400 });
      if (stale) return Response.json({}, { status: 409 });
      if (denied) return Response.json({ error: secret }, { status: 403 });
      if (!canWrite || JSON.stringify(body.expectedOrigins) !== JSON.stringify(origins)) throw new Error("Wrong base");
      origins = body.origins;
    } else reads++;
    return Response.json({ origins, canWrite });
  };
  const renderOrigins = (key, canManage) => root.render(<ProjectSettingsFields key={key}>
    <ProjectTestEgressOrigins projectId="7" canManage={canManage} />
  </ProjectSettingsFields>);
  const originField = () => query(".project-env input");
  renderOrigins("member", false);
  await waitFor(()=>query("h3")?.textContent==="测试环境出口白名单", "Missing section");
  if (reads || button("添加地址")) throw new Error("Reporter could read origins");
  renderOrigins("readonly", true);
  await waitFor(()=>query("code")?.textContent===address, "Read-only origins missing");
  if (button("删除") || button("添加地址")) throw new Error("Read-only changes available");
  canWrite = true;
  origins = [];
  renderOrigins("write", true);
  await waitFor(()=>button("添加地址"), "Could not add origin");
  button("添加地址").click();
  await waitFor(()=>originField() && document.activeElement===originField(), "Origin field not focused");
  for (const bad of ["https://user:password@api.test.example", "https://api.test.example/private",
    "ftp://api.test.example", "https://a.*.test", "*.192.168.1.1"]) {
    setValue(originField(), bad);
    await waitFor(()=>!button("保存").disabled && !query('[role="alert"]') && !query(".project-egress code"), "Invalid URL parsed");
    button("保存").click();
    await waitFor(()=>query('[role="alert"]'), "Rejected input not explained");
  }
  if (changes) throw new Error("Credentials sent to server");
  setValue(originField(), "  "+address+"/  ");
  await waitFor(()=>!query('[role="alert"]') && query(".project-egress code")?.textContent===address &&
    originField().value==="*.example.test" && !button("保存").disabled, "URL parse after error");
  button("保存").click();
  await waitFor(()=>edit(address,"删除"), "Origin did not save");
  button("添加地址").click();
  await waitFor(()=>originField(), "Cannot reopen address");
  setValue(originField(), "*.example.test:8443");
  await waitFor(()=>!button("保存").disabled, "Cannot submit wildcard");
  button("保存").click();
  await waitFor(()=>query('[role="alert"]')?.textContent.includes("已放行"), "Duplicate wildcard not recognized");
  if (changes !== 1) throw new Error("Duplicate written");
  stale = true;
  setValue(originField(), "http://api.example.test:8080");
  await waitFor(()=>!query('[role="alert"]'), "Error not cleared");
  button("保存").click();
  await waitFor(()=>button("重新读取") && !edit(address,"删除"), "Conflict not shown");
  stale = false;
  button("重新读取").click();
  await waitFor(()=>edit(address,"删除"), "Cannot recover from conflict");
  document.documentElement.dataset.theme="light";
  await envShot("egress-light", 1440);
  edit(address,"删除").click();
  await waitFor(()=>button("确认删除"), "Origin removal not confirmed");
  button("取消").click();
  await waitFor(()=>!button("确认删除") && edit(address,"删除")===document.activeElement, "Lost focus on cancel");
  edit(address,"删除").click();
  await waitFor(()=>button("确认删除"), "Cannot reopen removal");
  button("确认删除").click();
  await waitFor(()=>changes===3 && !origins.length && !edit(address,"删除"), "Cannot restore default");
  button("添加地址").click();
  await waitFor(()=>originField(), "Missing origin editor");
  const httpsPorts = () => query('[aria-label="HTTPS 端口"]');
  const httpPorts = () => query('[aria-label="HTTP 端口"]');
  setValue(originField(), "http://127.0.0.1:8080");
  await waitFor(()=>originField().value==="127.0.0.1" && httpPorts().value==="8080" && httpsPorts().disabled, "URL not split");
  button("保存").click();
  await waitFor(()=>query('[role="alert"]')?.textContent.includes("IPv4") && originField().value==="127.0.0.1", "Rejected IPv4 lost draft");
  const ips = ["https://172.16.246.71:31212", "http://93.184.216.34:8080"];
  for (const target of ips) {
    setValue(originField(), target);
    await waitFor(()=>!query('[role="alert"]') && query(".project-egress code")?.textContent===target, "IPv4 not parsed");
    if (query(".project-egress").textContent.includes("运维已批准")) throw new Error("Obsolete IPv4 restriction");
    button("保存").click();
    await waitFor(()=>edit(target,"删除") && !originField(), "IPv4 not saved");
    if (target === ips[0]) {
      button("添加地址").click();
      await waitFor(()=>originField(), "Cannot add second IPv4");
    }
  }
  if (JSON.stringify(origins) !== JSON.stringify(ips)) throw new Error("Wrong IPv4 ports");
  const previousReads = reads;
  renderOrigins("reload-ip", true);
  await waitFor(()=>ips.every(target=>edit(target,"删除")) && reads > previousReads, "Saved IPv4 list missing");
  const scope = query(".project-egress").textContent;
  if (!scope.includes("本项目明确放行的内网 IPv4（RFC 1918）HTTPS 地址跳过服务端证书校验") ||
      !scope.includes("公网 IPv4 和域名仍校验证书") || !scope.includes("跨域限制仍生效")) {
    throw new Error("Missing private HTTPS certificate scope");
  }
  await envShot("egress-ip", 1440);
  for (const target of ips) {
    edit(target,"删除").click();
    await waitFor(()=>button("确认删除"), "IPv4 delete missing");
    button("确认删除").click();
    await waitFor(()=>!edit(target,"删除") && !button("确认删除"), "IPv4 delete failed");
  }
  button("添加地址").click();
  await waitFor(()=>originField(), "Cannot add hostname");
  setValue(originField(), "https://api.example.test");
  await waitFor(()=>!httpsPorts().disabled && httpPorts().disabled, "Protocol reset failed");
  const protocols = () => document.querySelectorAll(".egress-protocol input[type=checkbox]");
  protocols()[1].click();
  await waitFor(()=>!httpPorts().disabled, "Dual protocol unavailable");
  setValue(httpsPorts(), "443,8443");
  setValue(httpPorts(), "8443");
  await waitFor(()=>httpPorts().value==="8443", "Ports not editable");
  button("保存").click();
  await waitFor(()=>query('[role="alert"]')?.textContent.includes("不能相同"), "Cross protocol conflict accepted");
  setValue(httpPorts(), "");
  await waitFor(()=>!query('[role="alert"]'), "Error not cleared");
  await envShot("egress-editor", 390);
  button("保存").click();
  await waitFor(()=>edit("http://api.example.test","删除") && edit("https://api.example.test:8443","删除")
    && edit("https://api.example.test","删除") && origins.length===3, "Wrong protocol or port expansion");
  button("添加地址").click();
  await waitFor(()=>originField(), "Missing all-ports form");
  const all = query(".project-egress form > label input[type=checkbox]");
  if(all.checked) throw new Error("All ports must be explicit");
  setValue(originField(), "*");
  all.click();
  await waitFor(()=>httpsPorts().disabled && all.checked, "All ports not selected");
  button("保存").click();
  await waitFor(()=>query('[role="alert"]'), "Bare wildcard accepted");
  setValue(originField(), "*.edge.example.test");
  await waitFor(()=>!query('[role="alert"]'), "Bare wildcard not cleared");
  button("保存").click();
  await waitFor(()=>edit("https://*.edge.example.test:*","删除"), "All ports not persisted");
  origins = Array.from({length:8}, (_,i)=> "https://api"+i+".test.example");
  renderOrigins("full", true);
  await waitFor(()=>button("添加地址")?.disabled && edit(origins[7],"删除"), "Limit not enforced");
  document.documentElement.dataset.theme="dark";
  await envShot("egress-dark", 390);
  denied = true;
  edit(origins[7],"删除").click();
  await waitFor(()=>button("确认删除"), "Removal unavailable");
  button("确认删除").click();
  await waitFor(()=>query('[role="alert"]') && !query("code") && !button("添加地址"), "Revoked access retained data");
  if (document.body.innerHTML.includes(secret)) throw new Error("Reflected write error");
  await checkBackfill(setValue);
  await network("/receipt", { method: "POST", body: JSON.stringify({ cancelled: true, saved: true, cleared: true, readOnly: true, changes, writes }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("edits project instructions and profile limits without dropping drafts or bypassing permissions", async () => {
  const [css, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-prompt-chromium-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.css") return response.writeHead(200, { "content-type": "text/css" }).end(css);
    if (request.url === "/fixture.js") {
      return response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    }
    const name = request.url?.match(/^\/capture\/([a-z-]+\.png)$/)?.[1];
    if (request.method === "POST" && (name || request.url === "/receipt")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (!name) {
        report(JSON.parse(body));
        return response.writeHead(204).end();
      }
      try {
        await captureConsoleVisual(profile, origin, "project-prompt", name, undefined, JSON.parse(body));
        return response.writeHead(204).end();
      } catch (error) {
        return response.writeHead(500).end(String(error));
      }
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/fixture.css"><style>#fixture { padding: 24px; max-width: 1050px; margin: auto; gap: 22px; overflow: auto; max-height: 100%; } @media (max-width:600px) { #fixture { padding: 14px; } }</style>
      <div class="app-shell" style="display: block"><main class="pp-page" aria-label="fe-agent 项目设置" id="fixture"></main></div><script type="module" src="/fixture.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project prompt browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/project-settings`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited before project Prompt receipt (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project Prompt browser receipt")), 50_000); }),
    ])).toEqual({ cancelled: true, saved: true, cleared: true, readOnly: true, changes: 11, writes: 2 });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 60_000);
