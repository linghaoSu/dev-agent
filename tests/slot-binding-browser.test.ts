import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";
import { componentThemes } from "./helpers/component-theme-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
${componentThemes}
import { createRoot } from "react-dom/client";

import { MemoryRouter } from "react-router-dom";
import { SkillBindingSection } from "./src/components/SkillBindingSection.tsx";
const root = createRoot(document.querySelector("#fixture"));
const query = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const network = window.fetch.bind(window);
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + document.body.textContent.slice(0, 160));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}

async function capture(name, scrollTo) {
  const response = await network("/capture/" + name + ".png", {
    method: "POST", body: JSON.stringify({ width: 1440, height: 900, scrollTo }),
  });
  if (!response.ok) throw new Error(await response.text());
}
const pinnedSha = "ab12".repeat(10), latest = "cd34".repeat(10);
const staleGroup = "sample/web/stale";
const fix = { skill: "ui-lab:forms", text: "保留已有补充", pinnedSha, incarnation: "forms-v1" };
const review = { skill: "ui-lab:keyboard", text: "检查键盘操作", pinnedSha, scopeKind: "group", scopeRef: "sample/web" };
const roles = Object.entries({ review: "评审", fix: "修复", "issue-plan": "Issue 计划",
    "mr-plan": "MR 修复计划", "issue-implement": "Issue 实施" })
  .map(([id, label]) => ({
    id, label, description: label + "任务使用的方法", genericMethodology: "内置方法示例", contract: ["按约定返回结果"],
    triggers: ["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"], previewTrigger: "MR_ASSIGNED_REVIEW",
    layouts: ["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"].map(trigger => ({
      trigger, triggerLabel: trigger === "SLASH_REVIEW" ? "评论评审" : "指派评审", blocks: [
        { id: "env", label: "环境", summary: "示例任务上下文", layer: "context" },
        { id: "slot", slot: true, summary: "通用方法", layer: "methodology" },
        { id: "output", label: "输出", summary: "结构化结果", layer: "contract" },
      ],
    })),
  }));
const saved = { own: { roles: { fix, "issue-implement": null }, extraSkills: [{ remove: "docs:old" }] },
  slots: [{ role: "review", effective: review, upgradeAvailable: { from: pinnedSha, to: latest } },
    { role: "fix", own: fix, effective: { ...fix, scopeKind: "project", scopeRef: "22" },
      upgradeAvailable: { from: pinnedSha, to: latest } }],
  extraSkills: [{ skill: "docs:manual", pinnedSha }] };
const sources = [{ scope: "group", name: "ui-lab", ownerGroupPath: "sample/web", status: "active",
  skills: ["forms", "keyboard", "components"].map(name => ({ name, description: "检查 " + name })) },
  { scope: "personal", owner: "alice", name: "mine", status: "active", skills: [{ name: "test" }] },
  { scope: "global", name: "empty", status: "active", skills: [] },
  { scope: "global", name: "archived", status: "delisted", skills: [{ name: "hidden" }] },
  { scope: "global", name: "docs", status: "active", skills: [{ name: "manual", description: "文档检查" }] }];
const writes = [];
let preview, copied;
Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { copied = text; } } });
window.fetch = async (url, init) => {
  const path = new URL(url, location.origin).pathname;
  if (path.endsWith("/roles")) return Response.json({ roles });
  if (path.endsWith("/sources")) return Response.json({ sources });
  if (path.endsWith("/preview")) {
    preview = JSON.parse(init.body);
    return Response.json({ lint: [], previews: [{ chars: 580, approxTokens: 280,
      skippedBlocks: [], warnings: ["合成预览"], skillIndex: [],
      segments: [{ blockId: "skill-prompt", layer: "skill-index", text: "按需索引" },
        { blockId: "slot", layer: "methodology", text: preview.draft?.roles?.review?.text ?? "继承" }] }] });
  }
  if (init?.method === "PUT") {
    const input = JSON.parse(init.body);
    writes.push(input);
    if (writes.length === 2) return Response.json({ message: "绑定已变化" }, { status: 409 });
    if (writes.length === 3) {
      const updated = { ...input.roles, review: { skill: input.roles.review } };
      return Response.json({ ...saved, own: { roles: updated, extraSkills: input.extraSkills },
        slots: ["review", "fix"].map(role => ({ role, own: updated[role],
          effective: { ...updated[role], scopeKind: "project", scopeRef: "23" } })) });
    }
    return Response.json(saved);
  }
  if (path.endsWith("/local")) {
    const local = { skill: "ui-lab:forms", pinnedSha };
    return Response.json({ ...saved, canWrite: true, own: { ...saved.own, extraSkills: [local] },
      extraSkills: [...saved.extraSkills, local] });
  }
  if (path.endsWith("/group/" + encodeURIComponent(staleGroup))) {
    // Registry returns merged entries (including stale names) plus separate
    // stale flags. A new registration may have a different SHA under the same name.
    const extraSkills = [{ skill: "ui-lab:keyboard", incarnation: "gone" },
      { skill: "ui-lab:forms", incarnation: "current" }, { skill: "removed:gone", incarnation: "gone" }];
    return Response.json({ ...saved, canWrite: true, own: { ...saved.own, extraSkills },
      slots: saved.slots.map(slot => slot.role === "fix" ? { ...slot, stale: true,
        effective: { ...slot.effective, scopeKind: "group", scopeRef: staleGroup } } : slot),
      extraSkills, staleExtraSkills: ["ui-lab:keyboard", "removed:gone"] });
  }
  return Response.json({ ...saved, canWrite: !path.endsWith("/private") });
};
const render = (kind, ref, focusSlot, prefillSkill) => root.render(<MemoryRouter>
  <SkillBindingSection scope={{ kind, ref }} scopeLabel={ref} openBinding={Boolean(focusSlot)}
    focusSlot={focusSlot} prefillSkill={prefillSkill} /></MemoryRouter>);
const byText = (sel, text) => all(sel).find(item => item.textContent === text);
const heading = role => query("#slot-heading-" + role);
const save = () => query('[data-testid="skill-binding-save"]');
const mode = name => byText(".slot-editor:not([hidden]) .segmented button", name);
const changeMethod = async name => {
  mode(name).click();
  await waitFor(() => mode(name)?.getAttribute("aria-pressed") === "true", "Did not switch to " + name);
};
const skill = role => query('[data-testid="skill-binding-' + role + '"]');
const pkg = role => query('[data-testid="skill-binding-' + role + '-package-choice"]');
const extraChoice = () => query('[data-testid="skill-binding-extra-choice"]');
const extraAdd = () => query('[data-testid="skill-binding-extra-add"]');
const ownExtra = name => query('[data-testid="skill-binding-extra-own-' + name + '"]');
const inheritedExtra = name => query('[data-testid="skill-binding-extra-inherited-' + name + '"]');
const options = select => [...select.options].map(item => item.value);
const select = (el, value) => { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); };
const open = async role => {
  heading(role).click();
  await waitFor(() => query("#slot-body-" + role)?.checkVisibility() &&
    all(".slot-editor").filter(el => el.checkVisibility()).length === 1, role + " did not open exclusively");
};
const checkScopeActions = role => {
  const host = query(role ? "#slot-body-" + role : "#skill-binding > .run-pref-card");
  const toolbar = host.querySelector(":scope > .run-pref-actions");
  const discard = byText("#skill-binding button", "撤销全部更改");
  if (all('[data-testid="skill-binding-save"]').length !== 1 ||
      !toolbar?.querySelector('[role="status"]')?.innerText.includes("本层所有任务槽位和按需技能"))
    throw new Error("Missing scope explanation or duplicate save action in " + role);
  for (const button of [discard, save()]) {
    if (!toolbar.contains(button) || !button.checkVisibility() || button.tabIndex < 0 || button.disabled)
      throw new Error("Unreachable scope action in " + role);
    button.focus({ preventScroll: true });
    if (document.activeElement !== button) throw new Error("Unfocusable scope action in " + role);
    button.blur();
  }
};
try {
  render("project", "22");
  await waitFor(() => all("button.slot-summary").length === 6, "Five slots and on-demand skills");
  if (!heading("extra")?.checkVisibility() || !heading("extra").innerText.includes("按需技能") ||
      query("#skill-binding").textContent.includes("附加技能")) throw new Error("Missing on-demand skill label");
  if (save() || all(".slot-editor").some(el => el.checkVisibility()) ||
      !heading("review").textContent.includes("sample/web") || !heading("fix").textContent.includes("ab12")) {
    throw new Error("Incorrect initial source, SHA or expansion");
  }
  await capturePair("summary", "#skill-binding");
  await open("review");
  if (query('[data-testid="skill-binding-review-upgrade"]') || !query("#slot-body-review").textContent.includes("需在该层升级"))
    throw new Error("Inherited update must belong to its source layer");
  mode("技能包").click();
  await waitFor(() => query('[data-testid="skill-binding-review"]') && save()?.disabled, "Incomplete selection should not clear the binding");
  const labels = [...pkg("review").options].map(item => item.textContent);
  if (pkg("review").value || !skill("review").disabled || !labels.includes("sample/web/ui-lab") ||
      !labels.includes("@alice/mine") || !labels.includes("docs") || labels.includes("empty") || labels.includes("archived"))
    throw new Error("Expected visible, active, nonempty packages with their owners and no automatic selection");
  select(pkg("review"), "docs");
  await waitFor(() => options(skill("review")).join() === "@choose,docs:manual", "Skill list should be restricted to the selected package");
  select(skill("review"), "docs:manual");
  await waitFor(() => !save().disabled, "Qualified skill was not accepted");
  checkScopeActions("review");
  heading("review").click();
  await waitFor(() => heading("review").getAttribute("aria-expanded") === "false", "Expected collapsed draft");
  checkScopeActions("");
  await open("review");
  if (skill("review").value !== "docs:manual" || writes.length) throw new Error("Collapse lost or submitted a draft");
  select(pkg("review"), "ui-lab");
  await waitFor(() => save().disabled && !options(skill("review")).includes("docs:manual"), "Previous package's choice was retained");
  await changeMethod("沿用上层");
  await changeMethod("技能包");
  if (!save().disabled || pkg("review").value !== "ui-lab" || skill("review").value !== "@choose")
    throw new Error("Partial choice lost or rebound to an inherited skill");
  mode("自定义文本").click();
  await waitFor(() => query("#slot-body-review textarea") && save()?.disabled, "Empty text should not save");
  const area = query("#slot-body-review textarea");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, "检查键盘焦点");
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => !save().disabled, "Text draft failed");
  query('[data-testid="skill-binding-review-generic"] > summary').click();
  select(query('[data-testid="skill-binding-review-rules"] select'), "SLASH_REVIEW");
  await waitFor(() => query('[data-testid="skill-binding-review-rules"] select').value === "SLASH_REVIEW", "Trigger choice");
  await capture("rules", "#slot-heading-review");
  query('[data-testid="skill-binding-review-preview"]').click();
  await waitFor(() => query("dialog[open] pre")?.textContent.includes("检查键盘焦点"), "No draft preview");
  if (preview.triggers.review !== "SLASH_REVIEW" || !query("dialog").textContent.includes("280 token")) throw new Error("Wrong trigger or size");
  select(query('dialog [aria-label="联调验证分支"]'), "mandatory");
  await waitFor(() => preview.sample.integration === "mandatory" && query("dialog pre"), "Integration preview");
  byText("dialog button", "复制全文").click();
  await waitFor(() => copied?.includes("检查键盘焦点"), "Copy prompt");
  await capture("preview");
  query('dialog [aria-label="关闭"]').click();
  await waitFor(() => !query("dialog"), "Close preview");
  await open("fix");
  query('[data-testid="skill-binding-fix-upgrade"]').click();
  await waitFor(() => byText("#slot-body-fix button", "取消"), "No confirmation step");
  if (writes.length) throw new Error("Unexpected write before confirmation");
  await capture("upgrade", "#slot-heading-fix");
  query('[data-testid="skill-binding-fix-upgrade"]').click();
  await waitFor(() => query("#skill-binding").textContent.includes("已升级到新版本"), "Expected upgrade completion");
  const payload = writes[0];
  if (payload.roles.review.text !== "检查键盘焦点" || payload.roles.fix.pinnedSha !== latest ||
    payload.roles.fix.text !== fix.text || payload.roles["issue-implement"] !== null || payload.extraSkills[0].remove !== "docs:old")
    throw new Error("Upgrade dropped untouched state or edited the wrong slot");
  await open("extra");
  const help = query('[data-testid="skill-binding-extras-help"]');
  if (!help?.checkVisibility() ||
      !help.innerText.includes("该技能所在技能包里的全部技能会以「名称 + 说明 + 文件路径」的索引出现在每个任务（含 rebase 与会话）提示词的开头") ||
      !help.innerText.includes("加载任一技能包还会让提示词带上浏览器工具说明"))
    throw new Error("Missing on-demand skill index or browser explanation");
  await capture("on-demand", "#slot-heading-extra");
  if (!extraChoice().disabled || !extraAdd().disabled) throw new Error("An empty addition must be disabled");
  select(pkg("extra"), "ui-lab");
  await waitFor(() => options(extraChoice()).includes("ui-lab:components"), "Missing on-demand option");
  select(extraChoice(), "ui-lab:components");
  await waitFor(() => !extraAdd().disabled && query("#slot-body-extra").innerText.includes("ui-lab:forms"), "Siblings not shown before adding");
  if (!save().disabled) throw new Error("The on-demand picker submitted a draft before adding");
  extraAdd().click();
  await waitFor(() => ownExtra("ui-lab:components") && extraAdd().disabled, "Missing draft or add was left active");
  select(pkg("extra"), "ui-lab");
  await waitFor(() => options(extraChoice()).includes("ui-lab:forms"), "Other skills from the package went missing");
  if (options(extraChoice()).includes("ui-lab:components")) throw new Error("Duplicate on-demand addition offered");
  byText("#slot-body-extra button", "本层移除").click();
  await waitFor(() => query('[data-testid="skill-binding-extra-own-docs:manual"]')?.textContent.includes("恢复"), "Missing removal record");
  checkScopeActions("extra");
  await capturePair("on-demand-draft", "#slot-body-extra .slot-skill-picker");
  await capture("scope-actions", '[data-testid="skill-binding-save"]');
  query('[data-testid="skill-binding-extra-preview"]').click();
  await waitFor(() => query('dialog [data-block="skill-prompt"]'), "Missing on-demand index in preview");
  if (!preview.draft.extraSkills.some(item => item.remove === "docs:manual") ||
      !preview.draft.extraSkills.some(item => item.remove === "docs:old") ||
      !preview.draft.extraSkills.includes("ui-lab:components")) throw new Error("Addition or removal missing from preview");
  query('dialog [aria-label="关闭"]').click();
  await waitFor(() => !query("dialog"), "Close index");
  ownExtra("docs:manual").querySelector("button").click();
  await waitFor(() => inheritedExtra("docs:manual") && ownExtra("docs:old"), "Removing a tombstone lost the wrong record");
  ownExtra("ui-lab:components").querySelector("button").click();
  await waitFor(() => !ownExtra("ui-lab:components") && save().disabled, "Manual undo did not return to the original draft");
  render("group", "private", "review", "ui-lab:forms");
  await waitFor(() => query('[data-testid="skill-binding-readonly"]') && mode("沿用上层")?.disabled, "Read-only link");
  if (save() || query('[data-testid="skill-binding-review"]')) throw new Error("Read-only prefill");
  render("project", "23", 'review"]', "ui-lab:forms");
  await waitFor(() => query("#skill-binding").textContent.includes("找不到指定"), "Invalid slot");
  render("project", "23", "review", "private:hidden");
  await waitFor(() => query("#skill-binding").textContent.includes("没有可用的对应技能"), "Invalid package");
  render("project", "23", "review", "ui-lab:forms");
  await waitFor(() => query('[data-testid="skill-binding-review"]')?.value === "ui-lab:forms", "No valid prefill");
  if (query('[data-testid="skill-binding-extra-own-docs:manual"]'))
    throw new Error("A previous scope’s draft leaked");
  mode("通用方法").click();
  await waitFor(() => mode("通用方法").getAttribute("aria-pressed") === "true" && !save()?.disabled, "Explicit generic");
  mode("沿用上层").click();
  await waitFor(() => save()?.disabled, "Restoring inheritance was not clean");
  await changeMethod("技能包");
  if (skill("review").value !== "ui-lab:forms") throw new Error("Link prefill lost across method changes");
  await open("fix");
  select(skill("fix"), "ui-lab:keyboard");
  await waitFor(() => !query('[data-testid="skill-binding-fix-upgrade"]'), "New selection retained old upgrade action");
  await changeMethod("自定义文本");
  await changeMethod("技能包");
  if (skill("fix").value !== "ui-lab:keyboard") throw new Error("Manual choice reverted to stored method");
  checkScopeActions("fix");
  query('[data-testid="skill-binding-fix-preview-prompt"]').click();
  await waitFor(() => query("dialog[open] pre"), "No restored preview");
  const expectedChoices = draft => draft.roles.review === "ui-lab:forms" &&
    draft.roles.fix.skill === "ui-lab:keyboard" && !draft.roles.fix.pinnedSha && draft.roles.fix.text === fix.text;
  if (!expectedChoices(preview.draft)) throw new Error("Wrong restored preview");
  query('dialog [aria-label="关闭"]').click();
  await waitFor(() => !query("dialog"), "Close restored preview");
  save().click();
  await waitFor(() => query("#skill-binding").textContent.includes("绑定已变化"), "Conflict should keep the draft");
  await changeMethod("沿用上层");
  await changeMethod("技能包");
  if (skill("fix").value !== "ui-lab:keyboard") throw new Error("Conflict lost selection");
  save().click();
  await waitFor(() => query("#skill-binding").textContent.includes("已保存技能绑定") && save().disabled, "Did not accept returned binding");
  if (!expectedChoices(writes[1]) || !expectedChoices(writes[2])) throw new Error("Save used a different draft than preview");
  select(skill("fix"), "ui-lab:forms");
  await changeMethod("通用方法");
  byText("#skill-binding button", "撤销全部更改").click();
  await waitFor(() => skill("fix")?.value === "ui-lab:keyboard", "Discard did not restore saved values");
  await changeMethod("沿用上层");
  await changeMethod("技能包");
  if (skill("fix").value !== "ui-lab:keyboard" || !save().disabled) throw new Error("Discard restored an earlier draft");
  render("project", "24", "fix", "ui-lab:components");
  await waitFor(() => skill("fix")?.value === "ui-lab:components" && pkg("fix").value === "ui-lab", "Missing package or skill prefill");
  checkScopeActions("fix");
  const link = query('[data-testid="skill-binding-fix-package"]');
  const first = pkg("fix").getBoundingClientRect(), second = skill("fix").getBoundingClientRect();
  if (!link?.checkVisibility() || link.getAttribute("href") !== "/skills/ui-lab" || link.target !== "_blank" ||
      !query("#slot-body-fix").innerText.includes("检查 components") || !query("#slot-body-fix").innerText.includes("ui-lab:keyboard") ||
      first.height < 32 || second.height < 32 || second.left - first.right < 8 || link.getBoundingClientRect().left - second.right < 8 ||
      document.documentElement.scrollWidth > document.documentElement.clientWidth)
    throw new Error("Bad picker spacing, missing skill info or broken package link");
  const checkButtons = () => {
    const previewButton = query('[data-testid="skill-binding-fix-preview-prompt"]');
    if ([previewButton, save()].some(button => {
      const style = getComputedStyle(button);
      return parseFloat(style.borderLeftWidth) < 1 || parseFloat(style.borderRadius) < 4 ||
        parseFloat(style.paddingInlineStart) < 12 || button.offsetHeight < 32;
    }) || save().disabled || getComputedStyle(previewButton).backgroundColor === getComputedStyle(save()).backgroundColor)
      throw new Error("Skill actions did not inherit secondary and primary button styles");
  };
  checkButtons();
  await capture("skill-picker-dark", "#slot-heading-fix");
  document.documentElement.dataset.theme = "light";
  await new Promise(resolve => requestAnimationFrame(resolve));
  await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
  checkButtons();
  await capture("skill-picker-light", "#slot-heading-fix");
  document.documentElement.dataset.theme = "dark";
  render("project", "24", "extra", "ui-lab:components");
  await waitFor(() => query('[data-testid="skill-binding-extra-prefilled"]')?.checkVisibility(), "Missing linked on-demand draft");
  ownExtra("ui-lab:components").querySelector("button").click();
  await waitFor(() => !ownExtra("ui-lab:components"), "Unable to dismiss linked draft");
  await open("review");
  await open("extra");
  if (ownExtra("ui-lab:components")) throw new Error("Repeated the same prefill after user removal");
  render("group", "local", "extra");
  await waitFor(() => ownExtra("ui-lab:forms")?.checkVisibility(), "Missing own on-demand skill");
  ownExtra("ui-lab:forms").querySelector("button").click();
  await waitFor(() => !ownExtra("ui-lab:forms") && !save().disabled, "Local removal did not become dirty");
  if (inheritedExtra("ui-lab:forms") || !inheritedExtra("docs:manual")) throw new Error("Guessed inheritance after local removal");
  save().click();
  await waitFor(() => writes.length === 4 && save().disabled, "No local removal write");
  if (writes[3].extraSkills.length || writes[3].roles.fix.skill !== fix.skill) throw new Error("On-demand save carried over another scope's draft");
  render("group", staleGroup, "fix");
  const rebind = () => query('[data-testid="skill-binding-fix-stale"] input');
  await waitFor(() => rebind()?.checkVisibility(), "Stale slot has no explicit rebind option");
  if (!heading("fix").innerText.includes("群组 " + staleGroup) ||
      !heading("fix").innerText.includes("原绑定失效") || heading("fix").innerText.includes("有更新") ||
      query('#slot-body-fix a.skill-package-link, [data-testid="skill-binding-fix-upgrade"], [data-testid="skill-binding-fix-effective"]') ||
      query("#slot-body-fix").textContent.includes("检查 forms") || query("#slot-body-fix").textContent.includes("同包技能也会"))
    throw new Error("New registration was shown as the old slot's active package");
  if (!heading("extra").innerText.includes("1 项生效") || !heading("extra").innerText.includes("2 项失效") ||
      query('[data-testid="skill-binding-extra-detail-ui-lab:keyboard"], [data-testid="skill-binding-extra-detail-removed:gone"]') ||
      !query('[data-testid="skill-binding-extra-detail-ui-lab:forms"]')?.textContent.includes("检查 forms") ||
      !heading("review").innerText.includes("ui-lab:keyboard")) throw new Error("Stale filters crossed skill or slot boundaries");
  await capture("stale-slot", "#slot-heading-fix");
  await open("extra");
  if (!ownExtra("ui-lab:keyboard")?.checkVisibility() || !ownExtra("removed:gone")?.checkVisibility() ||
      !query('[data-testid="skill-binding-extra-stale"]').innerText.includes("ui-lab:keyboard"))
    throw new Error("Missing stale entries or removal controls");
  const notice = query('[data-testid="skill-binding-extra-stale"]');
  const remove = notice.querySelector("button");
  for (const theme of ["light", "dark"]) {
    document.documentElement.dataset.theme = theme;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
    const text = notice.querySelector("span").getBoundingClientRect();
    const action = remove.getBoundingClientRect();
    const box = notice.getBoundingClientRect();
    if (!remove.checkVisibility() || action.height < 32 || (action.left - text.right < 8 && action.top - text.bottom < 8) ||
        action.left - box.left < 12 || box.right - action.right < 12 || action.top - box.top < 8 || box.bottom - action.bottom < 8)
      throw new Error("Stale skill removal is touching the warning text or the notice edge in " + theme);
    await capture("stale-notice-" + theme, '[data-testid="skill-binding-extra-stale"]');
  }
  await capture("stale-extra", "#slot-heading-extra");
  await open("fix");
  rebind().click();
  await waitFor(() => !save().disabled && query("#slot-body-fix").innerText.includes("检查 forms"), "Explicit rebind did not expose new package");
  await open("extra");
  byText("#slot-body-extra button", "移除并保存").click();
  await waitFor(() => writes.length === 5 && !ownExtra("ui-lab:keyboard"), "No stale extras write");
  const clean = writes[4];
  if (clean.roles.fix.incarnation || clean.roles.fix.pinnedSha || clean.roles.fix.skill !== fix.skill || clean.roles.fix.text !== fix.text ||
      clean.extraSkills[0].remove !== "ui-lab:keyboard" || clean.extraSkills[1].incarnation !== "current" ||
      clean.extraSkills[2].remove !== "removed:gone") throw new Error("Removal damaged a sibling or bound the obsolete version");
  render("system", "system", "review");
  await waitFor(() => mode("通用方法") && !mode("沿用上层"), "System cannot inherit from a parent");
  await network("/receipt", { method: "POST", body: JSON.stringify({ slots: roles.length, preview: true, writes: writes.length }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("edits slot methods, previews full prompts and keeps scoped draft permissions on desktop", async () => {
  const [css, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(path.join(os.tmpdir(), "slot-bindings-chromium-"));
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
        const viewport = JSON.parse(body);
        if (name.startsWith("skill-picker-") || name.startsWith("on-demand-draft")) {
          viewport.check = `(() => {
            const editor = document.querySelector(".slot-editor:not([hidden])");
            const frame = document.querySelector("#fixture").getBoundingClientRect();
            const picker = editor.querySelector(".slot-skill-picker").getBoundingClientRect();
            const actions = editor.querySelector(".run-pref-actions").getBoundingClientRect();
            return picker.top >= frame.top && actions.top >= picker.bottom && actions.bottom <= frame.bottom
              || "The skill picker and scope actions should appear together";
          })()`;
        }
        await captureConsoleVisual(profile, origin, "slot-bindings", name, undefined, viewport);
        return response.writeHead(204).end();
      } catch (error) {
        return response.writeHead(500).end(String(error));
      }
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/fixture.css"><style>#fixture { width: min(1040px, 100%); grid-column: 2; margin: 30px auto; height: calc(100vh - 60px); overflow: auto; }</style>
      <body class="app-shell"><main class="pp-page" aria-label="槽位设置" id="fixture"></main><script type="module" src="/fixture.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No slot browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/profile/22/settings`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited before slot receipt (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No slot browser receipt")), 33_000); }),
    ])).toEqual({ slots: 5, preview: true, writes: 5 });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 40_000);
