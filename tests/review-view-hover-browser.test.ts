import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";
import { navigationFiles, targetToken } from "../fixtures/substrate-reference-index/navigation.mts";
import type { DiffFile, ReviewViewCompareResponse, ReviewViewVersion } from "../packages/shared/src/review-view.ts";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";
import { devReviewView } from "../apps/web/src/views/review/dev-fixture.ts";
import { hoverLanguage } from "../apps/web/src/views/review/hover.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { ReviewViewPage } from "./src/views/review/ReviewViewPage.tsx";
const root = createRoot(document.getElementById("root"));
const toolbar = () => document.querySelector(".rv-type-state");
const notice = () => document.querySelector(".rv-type-notice");
async function wait(check, description) {
  const deadline = performance.now() + 7000;
  while (!check()) {
    if (performance.now() >= deadline) {
      const main = document.querySelector("#rv-main");
      const position = [location.search, main?.scrollTop, main?.clientHeight, main?.scrollHeight,
        document.querySelector(".rv-jump-back-button")?.textContent,
        history.state?.usr?.rvReturn?.anchor?.id, history.state?.usr?.rvReturn?.anchor?.offset,
        document.querySelector('[data-discussion="origin-note"]')?.getBoundingClientRect().top].join(" ");
      throw new Error(description + " " + position + " " + document.body.innerText.slice(0, 300));
    }
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
async function render(id, iid) {
  root.render(<BrowserRouter><ReviewViewPage key={id} id={id} /></BrowserRouter>);
  await wait(() => document.title.includes("MR !" + iid) && document.querySelector(".rv-diff-toolbar"), "diff did not render");
}
async function verifySignedOut(width) {
  const target = "/reviews/signed-out?view=files";
  const frame = document.createElement("iframe");
  frame.width = String(width);
  frame.height = "640";
  frame.style.cssText = "position:absolute;visibility:hidden;border:0";
  frame.src = target;
  document.body.append(frame);
  try {
    const login = () => frame.contentDocument?.querySelector('a[href^="/api/auth/gitlab/start?"]');
    await wait(login, "signed-out review did not render");
    const doc = frame.contentDocument;
    const section = login().closest(".rv-state-page");
    const main = section.closest(".rv-main");
    const panel = section.getBoundingClientRect();
    const workspace = main.closest(".rv-workspace").getBoundingClientRect();
    const button = login().getBoundingClientRect();
    return Math.abs(panel.left + panel.right - workspace.left - workspace.right) < 2
      && button.left >= workspace.left && button.right <= workspace.right
      && doc.documentElement.scrollWidth <= doc.documentElement.clientWidth
      && main.scrollWidth <= main.clientWidth
      && new URL(login().href).searchParams.get("returnTo") === target;
  } finally {
    frame.remove();
  }
}
if (location.pathname === "/reviews/signed-out") {
  root.render(<BrowserRouter><ReviewViewPage id="signed-out" /></BrowserRouter>);
} else try {
  const signedOutDesktop = await verifySignedOut(1280);
  const signedOutMobile = await verifySignedOut(360);
  await render("without-index", 11);
  const absentQuiet = !toolbar() && !notice();
  await render("history", 12);
  const historical = notice()?.textContent.includes("历史版本不提供类型信息") && !toolbar();
  await render("pending-failure", 13);
  const waiting = toolbar()?.textContent.includes("类型信息生成中") && !notice();
  await wait(() => toolbar()?.textContent.includes("类型信息不可用"), "unavailable toolbar never appeared");
  const unavailableWithoutReady = !toolbar()?.textContent.includes("类型信息已就绪");
  const refresh = toolbar().querySelector("button");
  const refreshAvailable = refresh?.textContent === "刷新" && !refresh.disabled;
  refresh.click();
  await wait(() => notice()?.textContent.includes("依赖安装失败"), "failure details did not appear");
  const noFalseToast = !document.body.textContent.includes("类型信息已加载");
  await render("fold-comments", 16);
  const gapTag = () => document.querySelector(".rv-context-gap-discussion");
  const gapNotes = () => document.querySelector("#rv-note-gap") && document.querySelector('[data-draft="gap"]');
  await wait(() => gapTag()?.textContent.includes("1 条未解决讨论") && gapTag().textContent.includes("1 条草稿"), "missing gap counts");
  gapTag().click();
  await wait(gapNotes, "gap discussion and draft were not revealed");
  document.querySelector('[aria-label="折叠此 hunk"]').click();
  await wait(() => !gapNotes() && gapTag()?.textContent.includes("1 条草稿"), "hunk fold lost loaded gap comments");
  gapTag().click();
  await wait(gapNotes, "loaded comments stayed behind the hunk fold");
  document.querySelector('[aria-label="折叠此文件"]').click();
  await wait(() => document.querySelector(".rv-file-header .rv-discussion-tag"), "missing folded file discussion");
  document.querySelector(".rv-file-header .rv-discussion-tag").click();
  await wait(gapNotes, "file tag did not reveal the first gap note");
  const mode = name => [...document.querySelectorAll(".rv-diff-toolbar button")].find(button => button.textContent.trim() === name);
  mode("并排").click();
  await wait(() => document.querySelector(".rv-split-table .rv-i18n-pill")?.textContent === "保存", "missing inline translation");
  document.querySelector(".rv-i18n-pill").click();
  await wait(() => document.querySelector(".rv-i18n-card-pinned"), "translation was not pinned");
  document.querySelector(".rv-code-fold-btn").click();
  await wait(() => !document.querySelector(".rv-i18n-card, .rv-i18n-pill, [data-draft=old]") &&
    document.querySelector(".rv-code-fold-pill")?.title.includes("含 1 条讨论"), "code fold lost the old-side draft count or left a stale translation");
  document.querySelector(".rv-code-fold-pill").click();
  await wait(() => document.querySelector("[data-draft=old]") && document.querySelector(".rv-i18n-pill"), "missing draft or translation after unfolding");
  mode("堆叠").click();
  await render("jump-navigation", 17);
  const startToken = () => document.querySelector('[data-tok="origin#0"]');
  const thread = () => document.querySelector('[data-discussion="origin-note"]');
  const scroller = () => document.querySelector("#rv-main");
  const backBar = () => document.querySelector(".rv-jump-back-button");
  const pressKey = (target, key, modifiers) => target.dispatchEvent(new KeyboardEvent("keydown",
    { key, bubbles: true, cancelable: true, ...modifiers }));
  await wait(() => startToken() && thread(), "missing jump origin");
  const destinationTable = () => document.querySelector("#rv-file-destination .rv-diff-table");
  if (destinationTable() || !document.querySelector("#rv-file-destination")?.textContent.includes("function target()"))
    throw new Error("distant files should be searchable without mounting their tables");
  if (!document.querySelector("#rv-file-origin .rv-row-text")?.textContent.includes("const item95"))
    throw new Error("long files should defer offscreen rows");
  startToken().focus();
  await wait(() => document.querySelector(".rv-overlays .rv-hover-card"), "keyboard type card missing");
  const beforeJump = startToken().getBoundingClientRect().top;
  pressKey(startToken(), "Enter", { ctrlKey: true });
  const targetRow = () => document.getElementById("rv-row-destination-hunk-n96");
  await wait(() => backBar()?.textContent.includes("a.ts:1") && targetRow() && scroller().scrollTop > 500,
    "keyboard jump did not reach a distant definition");
  const landed = targetRow().getBoundingClientRect().top;
  // Simulate a discussion expanding above the destination after the jump.
  destinationTable().rows[0].style.height = "320px";
  await wait(() => Math.abs(targetRow().getBoundingClientRect().top - landed) <= 2, "late layout shifted the linked line");
  scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
  scroller().scrollTop -= 220;
  destinationTable().rows[0].style.height = "";
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (Math.abs(targetRow().getBoundingClientRect().top - landed) <= 2) throw new Error("jump overrode user scrolling");
  pressKey(window, "ArrowLeft", { altKey: true });
  await wait(() => !backBar() && document.activeElement === startToken() &&
    Math.abs(startToken().getBoundingClientRect().top - beforeJump) <= 2, "type jump did not restore its token");
  // A discussion above the original line can finish loading after focus returns.
  const oldNotes = document.querySelector("#rv-file-origin .rv-outdated-section");
  oldNotes.open = true;
  await wait(() => Math.abs(startToken().getBoundingClientRect().top - beforeJump) <= 2,
    "late discussion displaced the restored token");
  oldNotes.open = false;
  await wait(() => document.activeElement === startToken() && Math.abs(startToken().getBoundingClientRect().top - beforeJump) <= 2,
    "closing the discussion displaced the restored token");
  scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
  oldNotes.open = true;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (Math.abs(startToken().getBoundingClientRect().top - beforeJump) <= 2) throw new Error("return overrode user scrolling");
  oldNotes.open = false;
  if (!targetRow()) throw new Error("visited definition lost its row on return");
  if (JSON.stringify(history.state).includes("target();")) throw new Error("source persisted in history");
  pressKey(startToken(), "ArrowRight", { altKey: true });
  await wait(() => backBar() && scroller().scrollTop > 500, "Alt+Right was treated as a token arrow");
  backBar().click();
  // A click dispatched by the fixture leaves focus on the token through navigation.
  // Wait for the scroll restoration too, then leave a visible discussion.
  await wait(() => !backBar() && document.activeElement === startToken() &&
    Math.abs(startToken().getBoundingClientRect().top - beforeJump) <= 2, "back bar did not restore the focused line");
  thread().scrollIntoView({ block: "center", behavior: "instant" });
  const beforeThread = thread().getBoundingClientRect().top;
  const beforeScroll = scroller().scrollTop;
  if (beforeThread < scroller().getBoundingClientRect().top || beforeThread >= scroller().getBoundingClientRect().bottom)
    throw new Error("discussion is outside the reader");
  const fileLink = document.querySelector('.rv-file-nav-item[href*="file=destination"]');
  if (!fileLink) throw new Error("file navigation missing");
  const hidden = document.querySelector('details:not([open]) [data-discussion="old-note"]');
  if (!hidden) throw new Error("missing closed outdated discussion");
  let measuredHidden = false;
  hidden.getBoundingClientRect = () => {
    measuredHidden = true;
    return Element.prototype.getBoundingClientRect.call(hidden);
  };
  fileLink.click();
  if (measuredHidden) throw new Error("file navigation measured a hidden discussion");
  await wait(() => location.search.includes("file=destination") && scroller().scrollTop > beforeScroll + 50, "file link did not navigate");
  const middleTable = () => document.querySelector("#rv-file-middle .rv-diff-table");
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (middleTable()) throw new Error("file jump mounted the skipped file behind the sticky header");
  history.back();
  await wait(() => history.state?.usr?.rvReturn?.anchor?.id === "origin-note" &&
    Math.abs(thread().getBoundingClientRect().top - beforeThread) <= 2, "discussion was not restored on return");
  const fileButton = document.querySelector('[data-tok="destination#file"]');
  const moduleToken = document.querySelector('[data-tok="origin#1"]');
  for (const anchor of [fileButton, moduleToken]) {
    if (anchor === fileButton) {
      anchor.click();
      const rebuild = () => [...document.querySelectorAll(".rv-refs-message button")].find(button => button.textContent === "重建类型信息");
      await wait(rebuild, "a missing file index must offer a rebuild");
      if (document.querySelector(".rv-refs-message").textContent.includes("未找到引用")) throw new Error("missing index shown as empty");
      rebuild().click();
      await wait(() => document.querySelector(".rv-refs-pending"), "type rebuild did not start");
    }
    else pressKey(anchor, "Enter", { altKey: true, shiftKey: true });
    await wait(() => document.querySelector(".rv-refs-preview .rv-def-peek-code")?.textContent.includes("./b") &&
      document.querySelector(".rv-refs-summary")?.textContent.includes("1 处"), "file reference preview missing");
    document.querySelector('.rv-def-peek [role="tab"]').click();
    await wait(() => document.querySelector(".rv-def-peek-code")?.textContent.includes("const item0"), "module did not open the target file");
    pressKey(document.querySelector(".rv-def-peek"), "Escape");
    await wait(() => !document.querySelector(".rv-def-peek") && document.activeElement === anchor, "file peek failed to restore focus");
  }
  document.getElementById("rv-file-middle").scrollIntoView({ block: "start", behavior: "instant" });
  await wait(middleTable, "the skipped file did not mount when scrolled into view");
  const oldToken = () => document.querySelector('[data-tok="middle#o0"]');
  await wait(oldToken, "missing deleted token");
  pressKey(oldToken(), "Enter", { altKey: true });
  const oldDefinition = () => document.querySelector(".rv-def-peek-code")?.textContent.includes("function legacy()");
  await wait(oldDefinition, "missing base definition");
  const oldTabs = document.querySelectorAll('.rv-def-peek [role="tab"]');
  oldTabs[1].click();
  await wait(() => document.querySelector(".rv-refs-preview .rv-def-peek-code")?.textContent.includes("legacy();"), "missing base reference");
  const oldReference = document.querySelector(".rv-refs-preview a.rv-primary").href;
  pressKey(oldTabs[1], "ArrowLeft");
  await wait(oldDefinition, "could not return to base definition");
  pressKey(document.querySelector(".rv-def-peek"), "Escape");
  await wait(() => !document.querySelector(".rv-def-peek"), "base peek did not close");
  // Headless Chromium has no pointing device. Exercise the desktop pointer path.
  const media = window.matchMedia.bind(window);
  window.matchMedia = query => media(query === "(hover: hover)" ? "all" : query);
  await render("private-selection", 14);
  const questionDialog = 'dialog[aria-label="智能问答"][open]';
  const openQuestions = () => [...document.querySelectorAll(".rv-main-inner .rv-chat-launcher")]
    .find(button => button.textContent.startsWith("智能问答"));
  await wait(openQuestions, "private questions button missing");
  const diffWidth = document.querySelector(".rv-main-inner").clientWidth;
  openQuestions().click();
  await wait(() => document.querySelector(questionDialog)?.textContent.includes("在差异中选择代码行，再点击「添加到对话」"),
    "private questions did not explain how to start");
  const panel = document.querySelector(questionDialog);
  if (panel.matches(":modal") || getComputedStyle(panel).position !== "fixed" ||
      diffWidth !== document.querySelector(".rv-main-inner").clientWidth) throw new Error("Private chat changed diff layout");
  panel.querySelector('[aria-label="移至左侧"]').click();
  await wait(() => panel.getBoundingClientRect().left <= 21, "chat did not move left");
  panel.querySelector('[aria-label="关闭智能问答"]').click();
  await wait(() => !document.querySelector(questionDialog), "private questions did not close");
  if (openQuestions().getBoundingClientRect().left > 21) throw new Error("collapsed launcher lost side");
  const first = document.querySelector('button[aria-label^="选择旧代码第 12 行"]');
  const last = document.querySelector('button[aria-label^="选择旧代码第 13 行"]');
  if (!first || !last) throw new Error("Old-side line selectors missing");
  const ask = () => [...document.querySelectorAll(".rv-thread-row button")].find(button => button.textContent === "添加到对话");
  first.click();
  await wait(ask, "selected line did not offer a private question");
  last.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
  await wait(() => last.closest("tr")?.nextElementSibling?.contains(ask() ?? null), "selection did not extend to the second old line");
  ask().click();
  await wait(() => openQuestions()?.textContent.endsWith("1"), "adding a line must leave chat folded");
  const code = document.querySelector('code[data-question-file="question-file"][data-side="new"]');
  code.scrollIntoView({ block: "center" });
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const from = walker.nextNode();
  let to = from;
  while (walker.nextNode()) to = walker.currentNode;
  const selection = getSelection();
  selection.setBaseAndExtent(to, to.length, from, 1);
  await wait(() => document.querySelector(".rv-chat-add"), "floating add missing");
  document.querySelector(".rv-chat-add").click();
  await wait(() => openQuestions()?.textContent.endsWith("2"), "reverse selection was not added");
  if (selection.isCollapsed || document.querySelector(questionDialog)) throw new Error("lost selection or expanded chat");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true }));
  openQuestions().click();
  await wait(() => document.querySelector(questionDialog + " .rv-composer-anchor"), "private question form did not open");
  const dialog = document.querySelector(questionDialog);
  const editor = dialog.querySelector('textarea[aria-label="问题"]');
  const submit = dialog.querySelector('button[type="submit"]');
  if (!editor.closest('[data-slot="input-group"]') ||
      dialog.querySelectorAll('[data-slot="attachment-group"] [data-slot="attachment"] details').length !== 2 ||
      !dialog.querySelector(".rv-chat-ref:last-of-type pre")?.textContent.includes("ew line")) throw new Error("lost excerpt or added duplicate");
  const references = dialog.querySelector(".rv-composer-anchor");
  if (getComputedStyle(references).userSelect !== "text") throw new Error("Private references cannot be selected for copying");
  const oldPathVisible = references.textContent.includes("src/review-before.ts");
  const draft = text => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, text);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  };
  draft("Why did these two lines change?");
  await wait(() => !submit.disabled, "private question composer did not enable");
  for (const modifier of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) {
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifier });
    if (!editor.dispatchEvent(enter) || editor.readOnly) throw new Error("Composer intercepted IME confirmation or newline");
  }
  const sendFetch = window.fetch;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  window.fetch = async (...args) => {
    const response = await sendFetch(...args);
    if (args[0] === "/api/review-views/private-selection/questions" && args[1]?.method === "POST") await held;
    return response;
  };
  submit.click();
  await wait(() => editor.readOnly, "missing in-flight question");
  for (const start of [0, 2]) {
    selection.setBaseAndExtent(from, start, to, to.length);
    document.dispatchEvent(new Event("selectionchange"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true }));
    await wait(() => dialog.querySelectorAll(".rv-chat-ref details").length === (start ? 4 : 3), "concurrent selection missing");
  }
  window.fetch = sendFetch;
  release();
  await wait(() => dialog.textContent.includes("Synthetic answer for the old lines."), "private answer not displayed");
  await wait(() => dialog.querySelector('.rv-discussion-body p :is(strong,[data-streamdown="strong"])')?.textContent === "Summary", "private markdown did not render");
  if (dialog.querySelector(".rv-discussion-body :is(img,iframe,a)") || !dialog.querySelector('[aria-label="复制回答"]'))
    throw new Error("private answer exposed active content or lacks a copy button");
  const citation = () => document.querySelector(questionDialog + ' .rv-claim[data-evidence-id="chat-private-answer-0"]');
  await wait(citation, "answer citations missing");
  const chat = () => document.querySelector(questionDialog);
  const newChat = () => chat().querySelector(".rv-dialog-head .rv-btn");
  if (newChat()?.textContent !== "新对话" || newChat().disabled || editor.placeholder !== "继续追问…" ||
      references.textContent.includes("新对话") || dialog.querySelector('.rv-discussion:last-of-type [aria-label="从这里继续"]') ||
      [...dialog.querySelectorAll("button")].some(button => button.textContent === "追问"))
    throw new Error("a selection-first answer should continue in the composer with New only in the header");
  const searchHistory = value => {
    const input = chat().querySelector('input[type="search"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const detail = () => document.querySelector(".rv-ev-dialog[open]");
  const captureChat = async name => {
    if (!${Boolean(process.env.CONSOLE_VISUAL_ARTIFACTS)}) return;
    await document.fonts.ready;
    if (!(await fetch("/private-dialog-" + name)).ok) throw new Error("Private dialog capture failed: " + name);
  };
  window.matchMedia = media;
  citation().scrollIntoView({ block: "center", behavior: "instant" });
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  citation().dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  await wait(() => document.querySelector(".rv-ev-preview")?.textContent.includes("new line"), "citation hover preview missing");
  const preview = () => document.querySelector(".rv-ev-preview[data-question]");
  if (!code.hasAttribute("data-cited") || !preview().querySelector(".rv-ev-cited") ||
      preview().querySelector(".rv-ev-del") || preview().textContent.includes("已核实行号"))
    throw new Error("wrong side or highlight in chat citation");
  const popover = preview().getBoundingClientRect(), chatRect = chat().getBoundingClientRect();
  if (popover.left < chatRect.right && popover.right > chatRect.left) throw new Error("preview covers chat");
  const action = newChat().getBoundingClientRect();
  if (action.top < chatRect.top || action.right > chatRect.right ||
      !newChat().contains(document.elementFromPoint(action.x + action.width / 2, action.y + action.height / 2)))
    throw new Error("locating an answer citation scrolled New chat out of the header");
  const highlighted = code.getBoundingClientRect();
  if (highlighted.top >= citation().getBoundingClientRect().bottom + 8 && highlighted.top >= popover.height + 16 &&
      highlighted.right > popover.left && highlighted.left < popover.right && highlighted.top < popover.bottom)
    throw new Error("preview covers the highlighted line despite available space");
  citation().dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
  await wait(() => !preview() && !code.hasAttribute("data-cited"), "hover left stale code marks");
  citation().dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  await wait(() => preview()?.textContent.includes("new line"), "cached hover failed");
  const copy = document.createRange();
  copy.selectNodeContents(preview().querySelector(".rv-ev-cited code"));
  selection.removeAllRanges();
  selection.addRange(copy);
  preview().querySelector(".rv-ev-cited code").click();
  if (detail() || !selection.toString().includes("new line")) throw new Error("copying the preview opened the dialog");
  selection.removeAllRanges();
  if (${Boolean(process.env.CONSOLE_VISUAL_ARTIFACTS)}) {
    citation().dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
    await wait(() => !preview(), "synthetic hover did not close before the mouse test");
  }
  await captureChat("preview");
  if (!${Boolean(process.env.CONSOLE_VISUAL_ARTIFACTS)}) {
    const foot = preview().querySelector(".rv-ev-preview-foot");
    foot.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    if (!foot.isConnected) throw new Error("pointerdown dismissed the card");
    foot.click();
  }
  await wait(() => detail()?.textContent.includes("new line"), "preview card did not open");
  detail().querySelector('[aria-label="关闭证据详情"]').click();
  await wait(() => !detail() && document.activeElement === citation(), "card did not return to the citation");
  citation().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  citation().focus();
  citation().click();
  await wait(() => detail()?.textContent.includes("new line"), "changed source did not open");
  detail().querySelector('[aria-label="下一条证据"]').click();
  await wait(() => detail()?.textContent.includes("unchanged caller") && detail().textContent.includes("diff 外"), "unchanged source missing");
  await captureChat("source");
  detail().querySelector(".rv-ev-expand").click();
  await wait(() => detail().textContent.includes("expanded context"), "source did not expand");
  searchHistory("Synthetic answer");
  await wait(() => !chat().querySelector('[data-status="FAILED"]'), "history did not refresh");
  searchHistory("");
  await wait(() => chat().querySelector('[data-status="FAILED"]'), "history did not restore");
  if (!detail()?.textContent.includes("expanded context")) throw new Error("history refresh reset the open source");
  pressKey(detail().querySelector(".rv-ev-frame"), "ArrowLeft");
  await wait(() => detail()?.textContent.includes("new line"), "first source not restored");
  detail().querySelector('[aria-label="关闭证据详情"]').click();
  await wait(() => !detail() && document.activeElement === citation(), "code dialog did not return focus to the answer");
  const answerVisible = dialog.open;
  if (editor.value || dialog.querySelectorAll(".rv-chat-ref details").length !== 2 ||
      !dialog.querySelector(".rv-chat-ref:last-of-type pre")?.textContent.includes("w line") ||
      dialog.querySelector(".rv-composer-anchor").textContent.includes("src/review-before.ts"))
    throw new Error("submission did not clear only the sent references");
  const failedTurns = [...dialog.querySelectorAll('[data-status="FAILED"]')].map(status => status.closest(".rv-discussion"));
  const failedTurn = failedTurns.find(turn => turn.textContent.includes("请检查权限和版本后重试"));
  if (!failedTurn?.textContent.includes("重新选择") || !failedTurn.textContent.includes("原图片未保存") ||
      !failedTurn.querySelector('[aria-label="复制问题"]') || failedTurn.querySelector(".rv-btn"))
    throw new Error("a failed turn should explain recovery without becoming a parent");
  const missingCode = failedTurns.find(turn => turn.textContent.includes("Missing hunk"));
  if (!missingCode?.textContent.includes("请定位代码") || missingCode.querySelector(".rv-btn"))
    throw new Error("retry must not omit an unavailable selection");
  const editFailed = reason => failedTurns.find(turn => turn.textContent.includes(reason))?.querySelector(".rv-btn");
  const editFirst = editFailed("回答超时");
  const editFollowUp = editFailed("Codex 授权未通过");
  for (const reason of ["模型服务返回错误", "模型 API Key 验证失败", "模型请求已限流"]) {
    if (!editFailed(reason)?.disabled) throw new Error("missing model diagnosis or overwrote a draft: " + reason);
  }
  if (!editFirst?.disabled || !editFollowUp?.disabled || editFirst.textContent !== "重新编辑")
    throw new Error("retry must preserve unsent code references");
  const stoppedTurn = dialog.querySelector('[data-status="CANCELLED"]').closest(".rv-discussion");
  const editStopped = [...stoppedTurn.querySelectorAll("button")].find(button => button.textContent === "重新编辑");
  if (!editStopped?.disabled || !stoppedTurn.querySelector('[title="定位文件"]')?.textContent.includes("src/review-after.ts"))
    throw new Error("an interrupted file question must retain its file and protect pending edits");
  const orphan = failedTurns.find(turn => turn.textContent.includes("原回答暂时无法追问"));
  if (!orphan?.textContent.includes("提问失败，请稍后重试") || orphan.querySelector(".rv-btn"))
    throw new Error("an unavailable parent must not turn a follow-up into a new question");
  const fullHead = dialog.querySelector(".rv-question-sha").textContent;
  const body = dialog.querySelector(".rv-dialog-body");
  const head = dialog.querySelector(".rv-dialog-head");
  const card = body.querySelector(".rv-discussion:last-of-type");
  const page = document.documentElement;
  const savedTheme = page.dataset.theme;
  const surfaces = new Set();
  for (const theme of ["light", "dark"]) {
    page.dataset.theme = theme;
    surfaces.add(getComputedStyle(dialog).backgroundColor);
    const form = submit.form.getBoundingClientRect();
    const buttonRect = submit.getBoundingClientRect();
    const record = card.getBoundingClientRect();
    const mine = card.querySelector(".rv-chat-mine").getBoundingClientRect();
    if (Math.abs(mine.right - record.right) > 1 || mine.width > record.width * .91 || !dialog.querySelector(".rv-chat-privacy"))
      throw new Error("Private chat lost message alignment or visibility notice");
    const answer = card.querySelector(".rv-discussion-body p").getBoundingClientRect();
    if (form.right - buttonRect.right < 10 || form.bottom - buttonRect.bottom < 8 ||
        answer.left - record.left < 12 || record.bottom - answer.bottom < 10 ||
        !card.textContent.includes("我的问题") || !card.textContent.includes("Agent 回答") ||
        card.querySelector(".rv-question-status").textContent !== "已回答" ||
        !body.querySelector('[data-status="FAILED"]') || !head.querySelector('[aria-label="关闭智能问答"]')) {
      throw new Error("Private question gutters, history or close control missing: " + theme);
    }
    const top = head.getBoundingClientRect().top;
    body.scrollTop = body.scrollHeight;
    if (!body.scrollTop || head.getBoundingClientRect().top !== top || body.scrollWidth > body.clientWidth ||
        dialog.scrollWidth > dialog.clientWidth || dialog.getBoundingClientRect().bottom > innerHeight) {
      throw new Error("Private question overflow: " + theme);
    }
    body.scrollTop = body.scrollHeight;
    await captureChat(theme);
  }
  if (savedTheme === undefined) delete page.dataset.theme;
  else page.dataset.theme = savedTheme;
  const distinctThemes = surfaces.size;
  const clearReferences = async () => {
    for (const remaining of [1, 0]) {
      dialog.querySelector(".rv-chat-ref details + .rv-icon-btn").click();
      await wait(() => dialog.querySelectorAll(".rv-chat-ref details").length === remaining, "reference not removed");
    }
  };
  draft("Keep this draft");
  await wait(() => !submit.disabled, "second private question composer did not enable");
  await clearReferences();
  editFirst.click();
  if (!editFirst.disabled || editor.value !== "Keep this draft") throw new Error("retry replaced a draft");
  draft("");
  await wait(() => !editFirst.disabled, "first question retry unavailable");
  editFirst.click();
  await wait(() => editor.value === "Explain both sides" && document.activeElement === editor, "retry did not focus the original question");
  const excerpts = [...references.querySelectorAll("pre")].map(node => node.textContent);
  if (excerpts.length !== 2 || !excerpts[0].endsWith("old first\nold second") || !excerpts[1].endsWith("ew line") ||
      !newChat().disabled || editor.readOnly) throw new Error("first retry lost its original context");
  draft("");
  await clearReferences();
  await wait(() => !editStopped.disabled, "cancelled question retry unavailable");
  editStopped.click();
  await wait(() => editor.value === "Explain the rename" && references.querySelectorAll("details").length === 1,
    "retrying an interrupted question lost file context");
  const addFile = () => document.querySelector('button[aria-label="将文件 src/review-after.ts 添加到对话"]');
  addFile().click();
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (references.querySelectorAll("details").length !== 1 ||
      !references.querySelector("pre").textContent.includes("src/review-before.ts → src/review-after.ts"))
    throw new Error("file attachment lost the rename or was added twice");
  references.querySelector('[aria-label="移除 src/review-after.ts"]').click();
  await wait(() => !references.querySelector("details") && editor.value === "Explain the rename", "removing file lost text");
  draft("");
  await wait(() => !editFollowUp.disabled, "follow-up retry unavailable");
  editFollowUp.click();
  await wait(() => editor.value === "What about the new line?" && references.textContent.includes("追问 · Why did these two lines change?") &&
    references.querySelectorAll("details").length === 2, "retry did not restore the original parent and code");
  draft("Keep this draft");
  dialog.querySelector(".rv-chat-ref details + .rv-icon-btn").click();
  await wait(() => dialog.querySelectorAll(".rv-chat-ref details").length === 1 && editor.value === "Keep this draft", "removing a reference lost draft");
  addFile().click();
  await wait(() => references.querySelectorAll("details").length === 2 && references.textContent.includes("追问 · Why did these two lines change?"),
    "mixed file, code and answer references lost");
  const addBlock = document.querySelector(".rv-hunk-heading .rv-question-add");
  if (!addBlock || !addFile().previousElementSibling.matches(".rv-file-stats") ||
      addBlock.dataset.tip !== "添加此变更块到智能问答" || addFile().dataset.tip !== "添加此文件到智能问答")
    throw new Error("context actions missing at end of header information");
  for (const button of [addFile(), addBlock]) {
    const before = button.getBoundingClientRect();
    const label = button.previousElementSibling.getBoundingClientRect();
    const seen = button.parentElement.querySelector(".rv-viewed-label,.rv-hunk-seen").getBoundingClientRect();
    if (before.left - label.right > 16 || before.left < label.right || before.right >= seen.left)
      throw new Error("plus escaped the left header group");
    button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    await wait(() => document.querySelector("#rv-tooltip")?.textContent === button.dataset.tip, "add tooltip missing");
    if (button.getBoundingClientRect().left !== before.left) throw new Error("add tooltip moved controls");
    pressKey(button, "Escape");
    await wait(() => !document.querySelector("#rv-tooltip"), "Escape left the add tip visible");
  }
  addBlock.click();
  await wait(() => references.querySelectorAll("details").length === 3, "hunk was not added");
  addBlock.click();
  if (!addBlock.isConnected || document.querySelector(".rv-hunk-seen input").checked ||
      !addBlock.previousElementSibling.matches(".rv-mono") || references.querySelectorAll("details").length !== 3)
    throw new Error("adding a hunk toggled viewed/fold or duplicated it");
  document.querySelector('[aria-label="折叠此 hunk"]').click();
  const foldedAdd = () => document.querySelector(".rv-hunk-folded .rv-question-add");
  await wait(foldedAdd, "collapsed hunk lost its add button");
  foldedAdd().focus();
  foldedAdd().click();
  if (!foldedAdd() || references.querySelectorAll("details").length !== 3 || editor.value !== "Keep this draft")
    throw new Error("collapsed add opened the hunk or changed the draft");
  document.querySelector('[aria-label="展开此 hunk"]').click();
  await wait(() => !foldedAdd(), "hunk did not reopen");
  submit.click();
  await wait(() => dialog.textContent.includes("此审查版本已不可提问"), "stale notice not displayed");
  const staleDraftRetained = editor.value === "Keep this draft" && submit.disabled && dialog.textContent.includes("重新选择代码行") &&
    dialog.querySelectorAll(".rv-chat-ref details").length === 3;

  card.querySelectorAll(".rv-chat-target")[1].click();
  await wait(() => CSS.highlights?.has("rv-chat-reference"), "missing jump highlight");
  if ([...CSS.highlights.get("rv-chat-reference")].map(range => range.toString()).join("") !== "ew line")
    throw new Error("jump did not restore the exact selected text");
  if (!citation()) openQuestions().click();
  await wait(citation, "source disappeared before diff jump");
  citation().click();
  await wait(() => detail()?.textContent.includes("new line"), "code preview did not reopen");
  [...detail().querySelectorAll("button")].find(button => button.textContent === "在 diff 中打开").click();
  await wait(() => !document.querySelector(questionDialog) && location.search.includes("hunk=question-hunk") &&
    document.querySelector(".rv-jump-back-button")?.textContent.includes("回答"), "no way back from answer diff");
  document.querySelector(".rv-jump-back-button").click();
  await wait(() => citation() && document.activeElement === citation(), "did not return to the answer link");
  root.render(<BrowserRouter><ReviewViewPage key="regenerate-source" id="regenerate-source" /></BrowserRouter>);
  const missingSource = () => document.querySelector(".rv-fatal-card");
  await wait(() => missingSource()?.textContent.includes("评审沙箱已不可用"), "source-loss reason did not render");
  const button = [...document.querySelectorAll("button")].find(button => button.textContent.trim() === "重新生成");
  if (!button || button.disabled) throw new Error("Regenerate was not available after source loss");
  button.click();
  await wait(() => document.title.includes("MR !15") && document.querySelector(".rv-diff-toolbar") && !missingSource(), "view did not recover after regeneration");
  const regenerated = Boolean(document.querySelector('button[aria-label^="选择旧代码第 12 行"]'));
  openQuestions().click();
  const nativeInput = () => document.querySelector(questionDialog + " textarea");
  await wait(nativeInput, "native whole-review composer missing");
  if (nativeInput().value || document.querySelector(".rv-chat-ref")) throw new Error("Previous review draft migrated");
  const suggestion = document.querySelector(questionDialog + " .rv-chat-suggestion");
  if (!suggestion) throw new Error("missing review starter");
  suggestion.click();
  await wait(() => nativeInput().value === "概括这次修改和影响范围" && document.activeElement === nativeInput(),
    "a suggestion must prefill the focused composer without sending");
  const canvas = document.createElement("canvas");
  canvas.height = canvas.width = 1;
  const image = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  const file = new File([image], "draft.png", { type: "image/png" });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  const picker = nativeInput().form.querySelector('input[type="file"]');
  let openedPicker = false;
  picker.addEventListener("click", event => { event.preventDefault(); openedPicker = true; });
  nativeInput().form.querySelector('[aria-label="添加图片"]').click();
  if (!openedPicker) throw new Error("Image picker did not open");
  picker.files = transfer.files;
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => document.querySelector('[data-slot="attachment-media"] img')?.naturalWidth === 1, "picked image missing");
  document.querySelector('[aria-label="移除图片 1"]').click();
  await wait(() => !document.querySelector(".rv-private-images") && !picker.value, "image not removed");
  // Resetting the picker also clears its assigned FileList in Chromium.
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  nativeInput().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  await wait(() => document.querySelector(".rv-private-images img")?.naturalWidth === 1, "image preview missing");
  document.querySelector('[aria-label="预览图片 1"]').click();
  await wait(() => document.querySelector(".rv-chat-preview img")?.naturalWidth === 1, "no full preview");
  nativeInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await wait(() => nativeInput() && !document.querySelector(".rv-chat-preview"), "Escape should dismiss the preview first");
  document.querySelector('[aria-label="关闭智能问答"]').click();
  await wait(() => openQuestions()?.textContent.endsWith("1"), "image missing from launcher count");
  openQuestions().click();
  await wait(nativeInput, "chat did not reopen");
  const askNative = async text => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(nativeInput(), text);
    nativeInput().dispatchEvent(new Event("input", { bubbles: true }));
    await wait(() => !nativeInput().form.querySelector('button[type="submit"]').disabled, "native submit unavailable");
    nativeInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  };
  const visibility = document.querySelector('.rv-chat-privacy select');
  if (visibility?.value !== "private") throw new Error("new conversation should be private");
  visibility.value = "review";
  visibility.dispatchEvent(new Event("change", { bubbles: true }));
  const listPath = "/api/review-views/regenerate-source/questions";
  const showsStatus = text => chat()?.querySelector(".rv-question-status")?.textContent === text &&
    chat().querySelector(".rv-chat-heading small")?.textContent === "当前 PR · " + text;
  let waitingReason = "project_capacity";
  window.fetch = async (url, options) => {
    const response = await sendFetch(url, options);
    if (url !== listPath || options?.method === "POST") return response;
    const page = await response.json();
    for (const row of page.questions) Object.assign(row, { status: "PENDING", waitingReason });
    return Response.json(page);
  };
  await askNative("Check this review");
  await wait(() => showsStatus("等待项目并发名额"), "capacity wait was not visible in the heading and answer");
  waitingReason = undefined;
  window.dispatchEvent(new Event("online"));
  await wait(() => showsStatus("等待处理"), "ordinary wait was mistaken for a running answer or capacity wait");
  window.fetch = sendFetch;
  window.dispatchEvent(new Event("online"));
  await wait(() => showsStatus("正在回答"), "project wait survived the worker claim");
  await wait(() => nativeInput().form.textContent.includes("引导会先停止"), "steer was not offered");
  if (document.querySelector(".rv-private-images")) throw new Error("private image reused");
  let settleStop;
  window.fetch = (url, options) => url === listPath + "/initial/cancel"
    ? new Promise(resolve => { settleStop = resolve; }) : sendFetch(url, options);
  const stop = [...nativeInput().form.querySelectorAll("button")].find(button => button.textContent === "停止");
  stop.click();
  await wait(() => settleStop && stop.disabled, "explicit stop did not await confirmation");
  if (document.querySelector(questionDialog).textContent.includes("已取消")) throw new Error("unconfirmed cancellation displayed");
  settleStop(new Response("{}", { status: 409 }));
  await wait(() => !stop.disabled && nativeInput().form.textContent.includes("回答状态已变化"), "failed cancellation was hidden");
  window.fetch = sendFetch;
  await askNative("Focus on the condition");
  await wait(() => nativeInput().form.textContent.includes("提交失败") && nativeInput().value === "Focus on the condition", "draft lost after interruption");
  nativeInput().form.querySelector('button[type="submit"]').click();
  await wait(() => nativeInput().form.textContent.includes("引导当前回答，不中断"), "live steering missing");
  await askNative("Address retries");
  await wait(() => nativeInput().form.textContent.includes("暂不接受引导") && nativeInput().value === "Address retries", "409 lost draft");
  await askNative("Check the other branch");
  await wait(() => nativeInput().form.textContent.includes("系统不会自动重发") && nativeInput().value === "Check the other branch", "timeout lost draft");
  await askNative("Focus on concurrency");
  await wait(() => document.querySelector(questionDialog)?.textContent.includes("Guided answer") && nativeInput().value === "", "live steer failed");
  if (nativeInput().form.querySelector(".rv-chat-ref") || newChat().disabled || nativeInput().form.textContent.includes("新对话"))
    throw new Error("sent question was pinned to the next draft");
  if (!nativeInput().form.textContent.includes("继续对话")) throw new Error("did not keep the same reply target");
  const privacy = () => chat().querySelector(".rv-chat-privacy select");
  if (privacy().value !== "review") throw new Error("follow-up lost the shared conversation");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(nativeInput(), "Private draft");
  nativeInput().dispatchEvent(new Event("input", { bubbles: true }));
  newChat().click();
  await wait(() => newChat().disabled && privacy().value === "private" && document.activeElement === nativeInput(),
    "New did not focus a private conversation");
  chat().querySelector('[aria-label="关闭智能问答"]').click();
  await wait(openQuestions, "chat did not collapse with a new draft");
  openQuestions().click();
  await wait(() => nativeInput()?.value === "Private draft" && privacy()?.getAttribute("aria-label") === "新会话可见性",
    "reopen attached a new draft to a shared conversation");
  let newRequest;
  window.fetch = (url, options) => {
    if (url !== listPath || options?.method !== "POST") return sendFetch(url, options);
    newRequest = JSON.parse(options.body);
    return Promise.resolve(new Response("{}", { status: 503 }));
  };
  await askNative("Private draft");
  await wait(() => newRequest && !nativeInput().readOnly, "new draft was not sent");
  if (newRequest.visibility !== "private" || newRequest.replyToQuestionId || newRequest.scope !== "review")
    throw new Error("New inherited the previous thread");
  window.fetch = sendFetch;
  const guided = [...chat().querySelectorAll(".rv-discussion")].find(section => section.textContent.includes("Guided answer"));
  guided.querySelector('.rv-chat-turn [aria-label="从这里继续"]').click();
  await wait(() => privacy().value === "review" && nativeInput().value === "Private draft", "could not return to the earlier conversation");
  const audience = privacy();
  audience.value = "private";
  audience.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => !nativeInput().readOnly && [...document.querySelectorAll(".rv-chat-mine select")].every(s => s.value === "private"),
    "revocation did not update the entire conversation");
  // Simulate a gap larger than one server page. Disconnect before the second
  // page, then replay its boundary and a late update for a confirmed stop.
  const prior = (await (await sendFetch(listPath)).json()).questions;
  const archive = Array.from({ length: 62 }, (_, i) => ({
    id: "turn-" + (62 - i), question: "Turn #" + (62 - i), status: "COMPLETED",
    answer: i === 59 ? "Search marker" : "Answer", viewTaskId: "regenerated-view-task", position: prior[0].position,
    ...(i === 0 && { replyToQuestionId: "turn-3" }),
    ...(i === 59 ? { fileId: "question-file", anchor: { hunkId: "question-hunk", side: "old", line: 12 } } : { scope: "review" }),
  }));
  let dropped = false, readPages = 0;
  window.fetch = (url, options) => {
    if (typeof url !== "string" || !url.startsWith(listPath)) return sendFetch(url, options);
    if (options?.method === "POST" || !options.headers?.["x-review-viewer"]) throw new Error("resume replayed a write or omitted the viewer");
    if (url === listPath) return Promise.resolve(Response.json({ canAskReview: true,
      nextBefore: "turn-13", questions: archive.slice(0, 50) }));
    if (url !== listPath + "?before=turn-13") throw new Error("unexpected private page URL");
    if (!dropped) { dropped = true; return Promise.reject(new TypeError("offline")); }
    readPages++;
    return Promise.resolve(Response.json({ canAskReview: true, questions: [...archive.slice(49),
      { ...prior[0], status: "RUNNING", answer: "Late result" }, prior[1]] }));
  };
  const historyButton = name => [...chat().querySelectorAll("button")].find(node => node.textContent.includes(name));
  const turnsShown = () => [...chat().querySelectorAll(".rv-chat-mine p")].map(node => node.textContent);
  window.dispatchEvent(new Event("online"));
  await wait(() => dropped && chat().textContent.includes("正在重试"), "a gap did not pause the conversation");
  if (turnsShown().length) throw new Error("incomplete resume exposed a partial history");
  window.dispatchEvent(new Event("online"));
  await wait(() => readPages && turnsShown().at(-1) === "Turn #62", "history did not reconnect");
  if (turnsShown().length !== 12 || turnsShown()[0] !== "Turn #51" || nativeInput().value !== "Private draft")
    throw new Error("conversation order or draft lost on resume");
  historyButton("更早").click();
  await wait(() => turnsShown().at(-1) === "Turn #50", "older page unavailable");
  historyButton("较新").click();
  await wait(() => turnsShown().at(-1) === "Turn #62", "could not page forward");
  historyButton("查看原问题").click();
  await wait(() => turnsShown().at(-1) === "Turn #3", "could not locate original turn");
  if (chat().textContent.includes("Late result") || !chat().querySelector('[data-status="CANCELLED"]'))
    throw new Error("cancelled answer resumed");
  searchHistory("search MARKER");
  await wait(() => turnsShown().length === 1 && turnsShown()[0] === "Turn #3", "answer search failed");
  chat().querySelector('button[title="定位代码"]').click();
  await wait(() => [...(CSS.highlights?.get("rv-chat-reference") ?? [])].some(range => range.toString() === "old first"),
    "history citation changed sides or lines");
  if (openQuestions()) openQuestions().click();
  await wait(() => nativeInput() && historyButton("回到最新"), "conversation unavailable after citation");
  historyButton("回到最新").click();
  await wait(() => turnsShown().at(-1) === "Turn #62", "search did not reset");
  window.fetch = sendFetch;
  window.dispatchEvent(new Event("online"));
  await wait(() => chat().textContent.includes("Guided answer") && nativeInput()?.value === "Private draft", "draft changed after paging");
  document.querySelector('button[aria-label^="选择旧代码第 12 行"]').click();
  await wait(ask, "no code attachment after regeneration");
  ask().click();
  nativeInput().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  await wait(() => document.querySelector(".rv-chat-ref details") && document.querySelector(".rv-private-images img"),
    "draft references missing before account change");
  const pendingReads = [];
  window.fetch = (url, options) => {
    if (url !== listPath || options?.method === "POST") return sendFetch(url, options);
    // Deliberately ignore AbortSignal so a stale success can arrive after a denial.
    return new Promise(resolve => pendingReads.push({ resolve, options }));
  };
  const expectHidden = () => {
    const contents = document.querySelector(questionDialog).textContent;
    if (nativeInput() || document.querySelector(".rv-chat-ref, .rv-private-images, .rv-chat-history") ||
        contents.includes("Guided answer") || contents.includes("Focus on the condition"))
      throw new Error("history or composer restored without fresh access");
  };
  const reopen = async count => {
    document.querySelector('[aria-label="关闭智能问答"]').click();
    await wait(openQuestions, "chat did not collapse");
    openQuestions().click();
    await wait(() => pendingReads.length === count, "missing fresh authorization");
    if (!pendingReads[count - 1].options.headers?.["x-review-viewer"]) throw new Error("missing viewer check");
    expectHidden();
  };
  await reopen(1);
  await reopen(2);
  const restored = await sendFetch(listPath);
  pendingReads[1].resolve(restored.clone());
  await wait(() => nativeInput()?.value === "Private draft" &&
    document.querySelector(".rv-chat-ref details") && document.querySelector(".rv-private-images img") &&
    document.querySelector(questionDialog).textContent.includes("Guided answer"), "authorized reopen lost draft or history");
  searchHistory("Private search");
  await wait(() => !turnsShown().length, "search did not filter before switching accounts");
  await reopen(3);
  pendingReads[2].resolve(new Response("{}", { status: 403 }));
  await wait(() => document.querySelector(questionDialog).textContent.includes("无法读取智能问答"), "no access denial");
  expectHidden();
  let staleRead = false;
  pendingReads[0].resolve({ ok: true, json: async () => {
    const body = await restored.json();
    staleRead = true;
    return body;
  } });
  await wait(() => staleRead, "stale response was never delivered");
  await new Promise(resolve => requestAnimationFrame(resolve));
  expectHidden();
  const reopenAfterDenial = async () => {
    window.fetch = async (url, options) => {
      const response = await sendFetch(url, options);
      if (url !== listPath || options?.method === "POST") return response;
      const data = await response.json();
      const other = { ...data.questions[1], id: "other", conversationId: "other", visibility: "review", readOnly: true,
        canFollowUp: false, question: "Shared from another reviewer", answer: "Read only" };
      return Response.json({ ...data, questions: [other, ...data.questions.reverse()] });
    };
    document.querySelector('[aria-label="关闭智能问答"]').click();
    await wait(openQuestions, "denied chat did not collapse");
    if (openQuestions().querySelector("span")) throw new Error("revoked attachment count retained");
    openQuestions().click();
    await wait(nativeInput, "chat did not verify access again");
    if (nativeInput().value || chat().querySelector('input[type="search"]')?.value || document.querySelector(".rv-chat-ref, .rv-private-images"))
      throw new Error("revoked text, reply, image or code restored after authorization");
  };
  await reopenAfterDenial();
  let resumedRequest;
  window.fetch = (url, options) => {
    if (url !== listPath || options?.method !== "POST") return sendFetch(url, options);
    resumedRequest = JSON.parse(options.body);
    return Promise.resolve(Response.json({ error: "review_view_not_found" }, { status: 404 }));
  };
  await askNative("Question after losing project access");
  await wait(() => document.querySelector(questionDialog)?.textContent.includes("草稿已清除"), "POST denial ignored");
  if (resumedRequest?.replyToQuestionId !== "guided" || resumedRequest.visibility !== "private")
    throw new Error("opening history did not continue the latest owned turn");
  expectHidden();
  await reopenAfterDenial();
  // A completed conversation is no longer polling. Switching accounts in a
  // different tab must still invalidate the old history when this tab returns.
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(() => !nativeInput(), "background conversation retained access");
  window.fetch = (url, options) => url === listPath
    ? Promise.resolve(new Response("{}", { status: 401 })) : sendFetch(url, options);
  delete document.hidden;
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(() => document.querySelector(questionDialog)?.textContent.includes("草稿已清除"), "account change was not checked");
  expectHidden();
  window.fetch = sendFetch;

  window.history.replaceState(null, "", "/reviews/regenerate-source");
  root.render(<BrowserRouter key="comparison"><Routes>
    <Route path="/reviews/regenerate-source" element={<ReviewViewPage id="regenerate-source" />} />
    <Route path="/reviews/previous-review" element={<ReviewViewPage id="previous-review" />} />
    <Route path="/reviews/regenerate-source/compare" element={<ReviewViewPage id="regenerate-source" compare />} />
  </Routes></BrowserRouter>);
  const versions = () => document.querySelector(".rv-version-button");
  await wait(versions, "review version menu missing");
  versions().click();
  const compareLink = () => document.querySelector("a.rv-version-compare");
  await wait(compareLink, "version menu did not offer a comparison");
  document.querySelector('.rv-version-menu a[href="/reviews/previous-review"]').click();
  await wait(() => versions()?.textContent.includes("SUPERSEDED") && openQuestions(), "archived view missing");
  openQuestions().click();
  await wait(() => chat()?.textContent.includes("Archived explanation"), "no private history on the original view");
  if (!chat().textContent.includes("旧版本 · 只读") || !chat().textContent.includes("已有新提交") ||
      !chat().querySelector('code[title="0123456789abcdef0123456789abcdef01234567"]') ||
      nativeInput() || newChat() || chat().querySelector('[aria-label="从这里继续"]') || historyButton("重新编辑") || historyButton("停止"))
    throw new Error("history lost its original version or allowed a write");
  chat().querySelector('button[title="定位文件"]').click();
  await wait(() => document.querySelector('code[data-question-file="question-file"][data-side="new"]')?.textContent.includes("removed later"),
    "file reference did not open the old diff");
  if (addFile()) throw new Error("archived file accepted new attachments");
  chat().querySelector('button[title="定位代码"]').click();
  await wait(() => [...(CSS.highlights?.get("rv-chat-reference") ?? [])].some(range => range.toString() === "removed later"),
    "an archived citation moved to an unrelated line on the new head");
  if (openQuestions()) openQuestions().click();
  await wait(() => chat()?.textContent.includes("Archived explanation"), "archived conversation could not reopen");
  window.fetch = (url, options) => url === "/api/review-views/previous-review/questions?history=1"
    ? Promise.resolve(new Response("{}", { status: 403 })) : sendFetch(url, options);
  window.dispatchEvent(new Event("online"));
  await wait(() => chat()?.textContent.includes("无法读取智能问答"), "archived access was not rechecked");
  if (chat().textContent.includes("Archived explanation") || chat().querySelector(".rv-chat-target"))
    throw new Error("revoked history leaked a private answer or citation");
  window.fetch = sendFetch;
  // The file citation selected the Files tab. The version picker lives on the overview.
  document.querySelector('[aria-label="关闭智能问答"]').click();
  document.querySelector(".rv-sidebar-tabs a").click();
  await wait(versions, "version menu missing after returning from the archived file");
  versions().click();
  await wait(() => document.querySelector('.rv-version-menu a[href="/reviews/regenerate-source"]'), "current view link missing");
  document.querySelector('.rv-version-menu a[href="/reviews/regenerate-source"]').click();
  await wait(() => versions()?.textContent.includes("READY"), "return to the current review failed");
  versions().click();
  await wait(compareLink, "comparison missing after archived questions");
  compareLink().click();
  const pair = () => [...document.querySelectorAll(".rv-compare-pickers code")].map(sha => sha.textContent);
  const patch = () => document.querySelector('section[aria-label="range-diff"] .rv-range-file');
  await wait(() => pair().length === 2 && patch(), "version comparison did not render");
  patch().querySelector("summary").click();
  const [added, reverted] = [...patch().querySelectorAll(".rv-range-lines")].map(section => section.innerText);
  const comparison = { from: new URLSearchParams(location.search).get("from"), pair: pair(),
    file: patch().querySelector(".rv-range-path").textContent, added, reverted };
  await fetch("/receipt", {method: "POST", body: JSON.stringify({signedOutDesktop, signedOutMobile, absentQuiet, historical, waiting, unavailableWithoutReady, refreshAvailable, noFalseToast, oldReference, oldPathVisible, answerVisible, fullHead, distinctThemes, staleDraftRetained, regenerated, comparison})});
} catch (error) {
  await fetch("/receipt", {method: "POST", body: JSON.stringify({error: String(error), location: location.pathname + location.search, stack: error.stack?.split("\n").slice(0, 3)})});
}
`;

it.skipIf(!chrome)("renders hover, folded comments and translations, private questions, regeneration and fixed-version comparison", async () => {
  const base = devReviewView("sample-hover-unavailable");
  const files = base.diff!.files.filter(file => file.newPath && hoverLanguage(file.newPath)).slice(0, 3);
  const initial = { ...base, diff: { ...base.diff!, files } };
  const { hover, ...withoutIndex } = initial;
  const [bundle, css] = await Promise.all([
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" },
      alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
    readFile("apps/web/src/styles.css", "utf8"),
  ]);
  const html = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/fixture.js"></script>';
  let report!: (value: unknown) => void;
  const receipt = new Promise(resolve => { report = resolve; });
  let reads = 0;
  const renamed: DiffFile = {
    fileId: "question-file", oldPath: "src/review-before.ts", newPath: "src/review-after.ts",
    change: "renamed", binary: false, generated: false, additions: 1, deletions: 2, truncated: false,
    oldLineCount: 13, newLineCount: 12,
    hunks: [{ hunkId: "question-hunk", header: "@@ -12,2 +12 @@",
      oldStart: 12, oldLines: 2, newStart: 12, newLines: 1,
      lines: [{ kind: "del", oldLine: 12, text: "old first" }, { kind: "del", oldLine: 13, text: "old second" },
        { kind: "add", newLine: 12, text: "new line" }],
    }],
  };
  const selectionView = { ...withoutIndex, view: { ...base.view, id: "private-selection", mergeRequestIid: 14, status: "READY", viewTaskId: "pinned-view-task" },
    capabilities: { ...base.capabilities, comment: false, privateQuestions: true },
    diff: { ...withoutIndex.diff!, headSha: base.view.headSha, files: [renamed] },
  };
  const position = { headSha: selectionView.diff.headSha, baseSha: selectionView.diff.baseSha, startSha: selectionView.diff.startSha };
  const navFiles = navigationFiles.map(({ fileId, newPath, lines }): DiffFile => {
    const count = lines.length;
    const removed = fileId === "middle" ? [{ kind: "del" as const, oldLine: 1, text: "legacy();" }] : [];
    return { ...renamed, fileId, change: removed.length ? "modified" : "added", oldPath: removed.length ? newPath : null, newPath,
      additions: count, deletions: removed.length, oldLineCount: removed.length, newLineCount: count, hunks: [{
        hunkId: fileId + "-hunk", oldStart: removed.length, oldLines: removed.length, newStart: 1, newLines: count, header: "",
        lines: [...removed, ...lines.map((text, row) => ({ kind: "add" as const, newLine: row + 1, text }))],
      }] };
  });
  const navigationView = { ...withoutIndex, capabilities: { ...base.capabilities, rebuildTypes: true }, view: { ...base.view, id: "jump-navigation", mergeRequestIid: 17, status: "READY" },
    diff: { ...withoutIndex.diff!, headSha: base.view.headSha, files: navFiles }, hover: { ...hover!, status: "ready", headSha: base.view.headSha,
      source: { ts: { tool: "TypeScript", version: "5.9" } }, indexedFileIds: ["origin", "middle"], unindexedFiles: [] } };
  const fileId = "fold-file";
  const gap = { fileId, side: "new", line: 2, endLine: 3 };
  const foldView = { ...withoutIndex, view: { ...base.view, id: "fold-comments", mergeRequestIid: 16, status: "READY" },
    diff: { ...withoutIndex.diff!, files: [{
      ...renamed, fileId, change: "modified", oldPath: "src/label.ts", newPath: "src/label.ts", deletions: 1, oldLineCount: 6, newLineCount: 6,
      hunks: [{ hunkId: "fold-hunk", header: "", oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [
        { kind: "context", oldLine: 4, newLine: 4, text: "function label() {" },
        { kind: "del", oldLine: 5, text: "  return old;" },
        { kind: "add", newLine: 5, text: "  return t('save');" },
        { kind: "context", oldLine: 6, newLine: 6, text: "}" },
      ] }],
    }], i18n: {
      frameworks: ["vue-i18n"], configSource: "auto", locales: ["zh"], defaultLocale: "zh", localeFiles: [], localeParityGaps: [],
      keys: { save: { key: "save", status: "complete", translations: { zh: { value: "保存" } }, missingLocales: [], inAddedLine: true } },
      occurrencesByFile: { [fileId]: [{ fileId, side: "new", line: 5, col: 10, endCol: 19, key: "save", callee: "t", added: true }] },
      stats: { totalKeys: 1, completeKeys: 1, partialKeys: 0, missingKeys: 0, dynamicKeys: 0, addedMissingKeys: 0 },
    } },
  };
  const current: ReviewViewVersion = {
    id: "regenerate-source", version: 2, generation: 1, headSha: selectionView.view.headSha,
    status: "READY", createdAt: selectionView.view.createdAt, readyAt: selectionView.view.readyAt,
    units: 1, current: true, expired: false, closedAt: null,
  };
  const previous: ReviewViewVersion = { ...current, id: "previous-review", version: 1,
    headSha: "0123456789abcdef0123456789abcdef01234567", status: "SUPERSEDED", current: false };
  const comparison: ReviewViewCompareResponse = {
    from: previous, to: current,
    structural: { matchSource: "computed", units: [], splits: [], merges: [],
      counts: { unchanged: 0, changed: 0, added: 0, removed: 0, merged: 0 } },
    rangeDiff: { unchangedFiles: 0, files: [{ path: "src/review-after.ts", status: "changed",
      added: [{ kind: "add", text: "return input * 3;", count: 1 }], addedLines: 1,
      reverted: [{ kind: "add", text: "return input * 2;", count: 1 }], revertedLines: 1 }] },
    estimate: { tokens: null, samples: 0 }, capabilities: { explain: false },
  };
  const submitted: Array<Record<string, unknown>> = [];
  const turns: Array<Record<string, unknown>> = [];
  const directions: Array<Record<string, unknown>> = [];
  let changedSourceReads = 0;
  let chatVisibility = "review";
  let stops = 0;
  let retried: unknown;
  let regenerations = 0;
  let typeRebuild: "missing" | "pending" | "ready" = "missing";
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/api/review-views/jump-navigation")) {
      const url = new URL(req.url, "http://localhost");
      const send = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
      if (url.pathname.endsWith("/jump-navigation")) return send(navigationView);
      if (req.method === "POST" && url.pathname.endsWith("/rebuild-types")) {
        typeRebuild = "pending";
        return send({ status: "pending" });
      }
      if (url.pathname.endsWith("/files/middle")) return send({ hunks: navFiles[1]!.hunks,
        hover: { diagnostics: [], tokens: [], oldTokens: [{ line: 1, col: 1, len: 6, hover: "function legacy(): void",
          def: { path: "src/api.ts", line: 1, side: "base" } }] } });
      if (url.pathname.endsWith("/files/origin")) return send({ hunks: navFiles[0]!.hunks,
        hover: { diagnostics: [], tokens: [{ ...targetToken, def: { ...targetToken.def, fileId: "destination" } },
          { line: 2, col: 9, len: 3, hover: 'module "b.ts"', def: { fileId: "destination", path: "b.ts", line: 1, module: true } }] } });
      const file = url.searchParams.get("fileId"), token = url.searchParams.get("token");
      if (file === "middle" && token === "0" && url.searchParams.get("side") === "old") {
        const version = { side: "old", sha: navigationView.diff.baseSha };
        if (url.pathname.endsWith("/references")) return send({ ...version, status: "ready", source: "index", total: 1, listed: 1, changed: 0,
          files: [{ path: "src/deleted.ts", refs: [{ id: 0, where: "outside", line: 2 }] }] });
        const source = url.pathname.endsWith("/references/source");
        const line = source ? 2 : 1;
        return send({ ...version, origin: "repo", path: source ? "src/deleted.ts" : "src/api.ts", declStart: line, declEnd: line,
          nameLine: line, start: 1, end: 2, totalLines: 2, lines: source ? ["", "legacy();"] : ["export function legacy() {}", ""] });
      }
      if ((file === "origin" && token === "1") || (file === "destination" && token === "file")) {
        if (url.pathname.endsWith("/references") && token === "file" && typeRebuild !== "ready") {
          const status = typeRebuild === "pending" ? "pending" : "none";
          if (status === "pending") typeRebuild = "ready";
          return send({ status, files: [], total: 0, listed: 0, changed: 0 });
        }
        if (url.pathname.endsWith("/references")) return send({ status: "ready", source: "precise", total: 1, listed: 1, changed: 1,
          files: [{ path: "a.ts", fileId: "origin", refs: [{ id: 0, where: "changed", line: 2, col: 9, len: 3 }] }] });
        const source = url.pathname.endsWith("/references/source");
        const line = source ? 2 : 1;
        return send({ origin: "diff", side: "new", path: source ? "a.ts" : "b.ts", sha: base.view.headSha, declStart: line,
          declEnd: line, nameLine: line, start: 1, end: 2, totalLines: 2, lines: source ? ["target();", 'import "./b";'] : ["const item0 = 0;", ""] });
      }
      if (url.pathname.endsWith("/discussions")) return send({ currentUser: base.currentUser, discussions: [{
        discussionId: "old-note", file: { fileId: "origin" }, path: { oldPath: null, newPath: "a.ts" },
        resolvable: true, resolved: false, outdated: true, notes: [{ noteId: "old-note", author: base.currentUser,
          body: "Outdated", bodyHtml: "<p>Outdated</p>", createdAt: base.view.createdAt, awards: [] }],
      }, {
        discussionId: "origin-note", anchor: { hunkId: "origin-hunk", side: "new", line: 1 },
        resolvable: true, resolved: false, outdated: false, notes: [{ noteId: "origin-note", author: base.currentUser,
          body: "Origin", bodyHtml: "<p>Origin</p>", createdAt: base.view.createdAt, awards: [] }],
      }] });
      if (url.pathname.endsWith("/drafts")) return send([]);
    }
    if (req.url?.startsWith("/api/review-views/fold-comments")) {
      const url = new URL(req.url, "http://localhost");
      const send = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
      if (url.pathname.endsWith("/fold-comments")) return send(foldView);
      if (url.pathname.endsWith("/discussions")) return send({ currentUser: base.currentUser, discussions: [
        { discussionId: "gap", anchor: gap, resolvable: true, resolved: false, outdated: false, notes: [
          { noteId: "gap", author: base.currentUser, body: "Comment", bodyHtml: "<p>Comment</p>", createdAt: base.view.createdAt, awards: [] },
        ] },
      ] });
      if (url.pathname.endsWith("/drafts")) return send([
        { draftId: "gap", anchor: gap, body: "Gap draft", outdated: false },
        { draftId: "old", anchor: { hunkId: "fold-hunk", side: "old", line: 5 }, body: "Old draft", outdated: false },
      ]);
      if (url.pathname.endsWith("/lines")) {
        const start = Number(url.searchParams.get("start"));
        const end = Number(url.searchParams.get("end"));
        return send({ start, end, totalLines: 6, lines: ["const a = 1;", "const b = 2;", ""].slice(start - 1, end) });
      }
    }
    const theme = /^\/private-dialog-(light|dark|preview|source)$/.exec(req.url ?? "")?.[1];
    if (theme && process.env.CONSOLE_VISUAL_ARTIFACTS) {
      const origin = "http://127.0.0.1:" + req.socket.localPort;
      void captureConsoleVisual(profile, origin, "review", `private-question-desktop-${theme}.png`, undefined,
        { width: 1440, height: 900, ...(theme === "preview" && {
          scrollTo: '[data-evidence-id="chat-private-answer-0"]',
          hover: '[data-evidence-id="chat-private-answer-0"]',
          clickAfterCapture: ".rv-ev-preview[data-question] .rv-ev-preview-foot",
          check: 'document.querySelector(".rv-ev-preview[data-question] .rv-ev-preview-foot:hover") !== null',
        }) }).then(() => res.writeHead(204).end(), error => {
          console.error(error);
          res.writeHead(500).end();
        });
      return;
    }
    if (req.url === "/api/review-views/signed-out") {
      res.writeHead(401, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    if (req.url === `/api/merge-requests/${selectionView.view.projectId}/15/review-views?generation=all`) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([previous, current]));
      return;
    }
    if (req.url === "/api/review-views/regenerate-source/compare?from=previous-review") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(comparison));
      return;
    }
    if (req.url === "/api/review-views/previous-review") {
      const file = { ...renamed, hunks: renamed.hunks.map(hunk => ({ ...hunk,
        lines: hunk.lines?.map(line => line.kind === "add" ? { ...line, text: "removed later" } : line) })) };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...selectionView,
        capabilities: { ...base.capabilities, comment: false, privateQuestionHistory: true },
        view: { ...selectionView.view, id: previous.id, status: previous.status, mergeRequestIid: 15, headSha: previous.headSha },
        diff: { ...selectionView.diff, headSha: previous.headSha, files: [file] },
        newer: { id: current.id, status: current.status },
      }));
      return;
    }
    if (req.url === "/api/review-views/previous-review/questions?history=1" && req.method === "GET" && req.headers["x-review-viewer"]) {
      const pinned = { position: { ...position, headSha: previous.headSha }, viewTaskId: "pinned-view-task",
        fileIds: ["question-file"], fileId: "question-file", anchor: { hunkId: "question-hunk", side: "new", line: 12 } };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ questions: [
        { ...pinned, id: "answered", question: "Why this line?", status: "COMPLETED", answer: "Archived explanation" },
        { ...pinned, id: "stopped", question: "Was this removed?", status: "CANCELLED", answer: null },
      ] }));
      return;
    }
    if (req.url === "/api/review-views/regenerate-source/questions/guided/steer" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        directions.push(JSON.parse(body));
        res.writeHead(directions.length === 1 ? 409 : directions.length === 2 ? 504 : 202).end("{}");
      });
      return;
    }
    if (req.url === "/api/review-views/regenerate-source/questions/guided/visibility" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        chatVisibility = JSON.parse(body).visibility;
        res.writeHead(200).end("{}");
      });
      return;
    }
    if (req.url?.startsWith("/api/review-views/regenerate-source/questions/") && req.method === "POST") {
      stops++;
      res.writeHead(req.url.endsWith("/initial/cancel") ? 200 : 409).end("{}");
      return;
    }
    if (req.url === "/api/review-views/regenerate-source/questions") {
      if (req.method === "POST") {
        let body = "";
        req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          if (turns.length && !stops) return res.writeHead(409).end("{}");
          if (turns.length && !retried) {
            retried = JSON.parse(body).requestId;
            return res.writeHead(503).end("{}");
          }
          turns.push(JSON.parse(body));
          res.writeHead(202).end(JSON.stringify({ id: turns.length === 1 ? "initial" : "guided" }));
        });
        return;
      }
      const answered = directions.length === 3;
      const questions = turns.map((turn, i) => ({ id: i ? "guided" : "initial", question: turn.question,
        scope: "review", position, canFollowUp: true, replyToQuestionId: turn.replyToQuestionId,
        conversationId: "initial", visibility: chatVisibility,
        ...(Array.isArray(turn.images) && { attachmentCount: turn.images.length }),
        ...(i && !answered ? { canSteer: true } : {}),
        status: i ? (answered ? "COMPLETED" : "RUNNING") : stops ? "CANCELLED" : "RUNNING", answer: i && answered ? "Guided answer" : null }));
      res.writeHead(200).end(JSON.stringify({ canAskReview: true, questions }));
      return;
    }
    if (req.url === "/api/review-views/regenerate-source") {
      const view = { ...selectionView.view, id: "regenerate-source", mergeRequestIid: 15 };
      const payload = regenerations === 0
        ? { ...selectionView, content: null, diff: null, view: { ...view, status: "FAILED",
          statusReason: "评审沙箱已不可用，本次无法续接评审会话，请在页面上重新生成（将不带续接）" } }
        : { ...selectionView, view: { ...view, viewTaskId: "regenerated-view-task" }, generationInfo: { trigger: "regenerate" } };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
      return;
    }
    if (req.url === "/api/review-views/regenerate-source/regenerate" && req.method === "POST") {
      regenerations += 1;
      res.writeHead(202, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: "regenerate-source", status: "GENERATING", viewTaskId: "regenerated-view-task" }));
      return;
    }
    if (req.url?.startsWith("/api/review-views/private-selection")) {
      const url = new URL(req.url, "http://localhost");
      const send = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
      if (url.pathname.endsWith("/private-selection")) return send(selectionView);
      if (url.pathname.endsWith("/discussions")) return send({ currentUser: base.currentUser, discussions: [] });
      if (url.pathname.endsWith("/drafts")) return send([]);
      if (url.pathname.endsWith("/files/question-file")) return send({ hunks: renamed.hunks });
    }
    if (req.url?.startsWith("/api/review-views/private-selection/questions/private-answer/source?")) {
      const params = new URL(req.url, "http://localhost").searchParams;
      const changed = params.get("index") === "0";
      if (changed) changedSourceReads++;
      const line = changed ? 12 : 2;
      const start = changed ? line : Number(params.get("start") ?? 1);
      const lines = changed ? ["new line"] : ["export function formatLabel(text: string) {", "  // unchanged caller",
        "  return text.trim();", "}", "// expanded context"].slice(start - 1, Number(params.get("end") ?? 4));
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, source: {
        ...(changed ? { origin: "diff", fileId: renamed.fileId, path: renamed.newPath } : { origin: "repo", path: "lib/caller.ts" }),
        side: "new", sha: position.headSha, declStart: line, declEnd: line, nameLine: line,
        start, end: start + lines.length - 1, totalLines: changed ? line : 5, lines,
      } }));
      return;
    }
    if (req.url === "/api/review-views/private-selection/questions") {
      if (req.method === "POST") {
        let body = "";
        req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          submitted.push(JSON.parse(body));
          const initial = submitted.length === 1;
          res.writeHead(initial ? 202 : 409, { "Content-Type": "application/json" })
            .end(JSON.stringify(initial ? { id: "private-answer" } : { error: "review_view_stale" }));
        });
        return;
      }
      const first = submitted[0] && { ...submitted[0], ...(submitted[0].selections as Array<Record<string, unknown>>)[0] };
      const questions = first ? [
        { ...first, id: "private-answer", status: "COMPLETED", canFollowUp: true, answer: "**Summary** · Synthetic answer for the old lines. [Change](#code/head/src/review-after.ts:12) [Caller](#code/head/lib/caller.ts:2) ![remote](https://invalid.example/pixel.png) [external](https://invalid.example)" },
        { ...first, id: "private-failure", status: "FAILED", admissionFailed: true, canFollowUp: true, attachmentCount: 1, question: "旧版本的回退条件是什么？", answer: null },
        { ...first, id: "timeout", status: "FAILED", failureReason: "timeout", question: "Explain both sides", answer: null },
        { ...first, id: "model-error", status: "FAILED", failureReason: "model_http", question: "Explain this branch", answer: null },
        { ...first, id: "model-key", status: "FAILED", failureReason: "model_key", question: "Explain the old path", answer: null },
        { ...first, id: "model-limit", status: "FAILED", failureReason: "model_limit", question: "Why does this retry?", answer: null },
        { ...first, id: "model-auth", status: "FAILED", failureReason: "model_auth", replyToQuestionId: "private-answer", question: "What about the new line?", answer: null },
        { id: "missing-parent", scope: "review", status: "FAILED", failureReason: "future_unknown", replyToQuestionId: "private-failure", question: "Follow up", answer: null },
        { id: "missing-code", status: "FAILED", fileId: "question-file", anchor: { hunkId: "missing", side: "new", line: 1 }, question: "Missing hunk", answer: null },
        { id: "stopped-file", scope: "review", status: "CANCELLED", canFollowUp: true, fileIds: ["question-file"], question: "Explain the rename", answer: null },
        { ...first, id: "long-question", status: "COMPLETED", question: "long-path".repeat(80), answer: "identifier".repeat(400) },
      ] : [];
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        questions: questions.map(question => ({ ...question, position })), canAskReview: Boolean(first),
      }));
      return;
    }
    const id = /^\/api\/review-views\/([^/?]+)$/.exec(req.url ?? "")?.[1];
    if (id) {
      const iid = id === "without-index" ? 11 : id === "history" ? 12 : 13;
      const pending = id === "pending-failure" && reads++ === 0;
      const payload = { ...withoutIndex, view: { ...base.view, id, mergeRequestIid: iid, status: iid === 12 ? "SUPERSEDED" : "READY" },
        newer: pending ? {id: "later", status: "GENERATING"} : undefined,
        hover: iid === 13 ? pending ? { ...hover!, status: "pending" } : hover : undefined };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
      return;
    }
    if (req.url === "/receipt") {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        res.end();
        try { report(JSON.parse(body)); } catch { report({ error: "invalid browser receipt" }); }
      });
      return;
    }
    if (req.url === "/fixture.js") { res.writeHead(200, { "Content-Type": "text/javascript" }).end(bundle.outputFiles[0]!.text); return; }
    if (req.url === "/style.css") { res.writeHead(200, { "Content-Type": "text/css" }).end(css); return; }
    if (req.url?.startsWith("/api/")) { res.writeHead(404, { "Content-Type": "application/json" }).end("{}"); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "review-hover-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No review view fixture socket");
  const child = spawn(chrome!, [...consoleVisualChromeArgs, "--headless", "--window-size=1440,900", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/reviews/fixture?view=files`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observed = await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No review hover browser receipt")), 36_000); }),
    ]);
    console.log("Review hover browser receipt", observed);
    expect(observed).toEqual({ signedOutDesktop: true, signedOutMobile: true, absentQuiet: true, historical: true, waiting: true, unavailableWithoutReady: true,
      oldReference: expect.stringContaining("/-/blob/" + navigationView.diff.baseSha + "/src/deleted.ts#L2"),
      refreshAvailable: true, noFalseToast: true, oldPathVisible: true, answerVisible: true, fullHead: "HEAD " + selectionView.diff.headSha, distinctThemes: 2, staleDraftRetained: true, regenerated: true,
      comparison: { from: previous.id, pair: [previous.headSha.slice(0, 7), current.headSha.slice(0, 7)], file: "src/review-after.ts",
        added: expect.stringMatching(/本版新增的改动行\s+\+.*return input \* 3;/),
        reverted: expect.stringMatching(/本版撤回的改动行\s+\+.*return input \* 2;/) } });
    expect(regenerations).toBe(1);
    expect(stops).toBe(1);
    expect(chatVisibility).toBe("private");
    expect(directions).toEqual(["Address retries", "Check the other branch", "Focus on concurrency"].map(text => ({
      text, headSha: selectionView.diff.headSha, baseSha: selectionView.diff.baseSha, startSha: selectionView.diff.startSha,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), viewTaskId: "regenerated-view-task",
    })));
    expect(new Set(directions.map(d => d.requestId)).size).toBe(3);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.requestId).toBe(retried);
    expect(turns[0]).toMatchObject({ visibility: "review", scope: "review", viewTaskId: "regenerated-view-task",
      images: [{ mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) }] });
    expect(turns[1]).toMatchObject({ replyToQuestionId: "initial", question: "Focus on the condition" });
    expect(turns[1]).not.toHaveProperty("images");
    expect(turns[1]).not.toHaveProperty("scope");
    expect(submitted).toHaveLength(2);
    expect(changedSourceReads).toBe(1);
    expect(submitted[1]).toMatchObject({ question: "Keep this draft", replyToQuestionId: "private-answer", fileIds: ["question-file"], hunks: [{ fileId: "question-file", hunkId: "question-hunk" }], selections: [
      { fileId: "question-file", anchor: { hunkId: "question-hunk", side: "new", line: 12 }, startColumn: 2, endColumn: 8 },
    ] });
    expect(submitted[0]).toEqual({
      selections: [
        {fileId: "question-file", anchor: { hunkId: "question-hunk", side: "old", line: 12, endLine: 13 }},
        {fileId: "question-file", anchor: { hunkId: "question-hunk", side: "new", line: 12 }, startColumn: 2, endColumn: 8},
      ],
      headSha: selectionView.diff.headSha, baseSha: selectionView.diff.baseSha, startSha: selectionView.diff.startSha,
      viewTaskId: "pinned-view-task", visibility: "private", question: "Why did these two lines change?", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 45_000);
