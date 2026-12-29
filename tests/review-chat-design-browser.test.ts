import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "vitest";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;


// Open Design export only. Actual Selection and Range, no system clipboard or account.
const interactions = String.raw`
  const by = id => document.getElementById(id);
  const check = (ok, step) => { if (!ok) throw Error(step); };
  const paint = () => new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const hit = b => {
    const {x,y,width,height} = b.getBoundingClientRect();
    return !b.hidden && b.contains(document.elementFromPoint(x+width/2,y+height/2));
  };
  const expected = "ction refund(order: Order) {\n  const key = order.id\n  return client.refund(order, key)\n}";
  const popup = by('pick');
  const selection = getSelection();
  const ready = async () => {
    const until = performance.now() + 2000;
    do {
      await paint();
      if (hit(popup)) return;
    } while (performance.now() < until && !window.visualErrors.length);
    throw Error("selection action unavailable " + JSON.stringify({
      errors:window.visualErrors, hidden:popup.hidden, rect:popup.getBoundingClientRect(),
      selected:selection.toString().length, scrollY, height:innerHeight
    }));
  };
  const exact = () => {
    check(selection.toString() === expected, 'exact characters including indentation');
    check(hit(popup), 'selection action must be clickable');
    const r=popup.getBoundingClientRect();
    for (const box of [...selection.getRangeAt(0).getClientRects(), document.querySelector(".comment").getBoundingClientRect()]) {
      if (box.width) check(r.bottom <= box.top || r.top >= box.bottom || r.right <= box.left || r.left >= box.right, 'selection or inline comment obscured');
    }
  };
  setup('selection');
  await ready();
  exact();
  popup.click();
  check(selection.toString() === expected && popup.hidden, 'preserve selection on pin');
  check(hit(by('bubble')) && by('count').textContent === '1','pin remains collapsed');
  setup('reverse');
  await ready();
  exact();
  popup.click();
  const source=by('source0').firstChild;
  const from=source.data.indexOf('orders.read');
  by('source0').scrollIntoView({block:'center'});
  selection.setBaseAndExtent(source,from,source,from+11);
  await ready();
  check(hit(popup), 'second file action');
  popup.click();
  check(by('count').textContent === '2' && hit(by('bubble')), 'cross-file pins');
  const width=by('diff').clientWidth;
  by('bubble').click();
  by('attachments').querySelector('button').click();
  const preview=by('preview').textContent;
  check(preview.includes(expected) && preview.includes('src/payment.ts:52–55') &&
    preview.includes('52 行 17 列') && preview.includes('55 行 1 列') && preview.includes('c84e9d1'), 'selection metadata');
  by('side').click();
  check(by('diff').clientWidth === width && by('chat').getBoundingClientRect().left < 40,'float left');
  by('attachments').querySelector('[aria-label^="移除"]').click();
  check(by('count').textContent === '1', 'remove a single reference');
  by('min').click();
  setup('selection');
  await ready();
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  check(popup.hidden,'dismiss selection action');
  selection.removeAllRanges();
  await paint();
  check(popup.hidden, 'empty selection');
`;

it.skipIf(!chrome || !process.env.CONSOLE_VISUAL_ARTIFACTS).each(["review-agent-chat", "task-preview-evidence", "usage-task-receipts"])(
  "renders the desktop Open Design %s without a live account", async name => {
  const source = await readFile(`docs/design/console/${name}.html`, "utf8");
  const page = source.replace("<script>", `<script>window.visualErrors=[];window.addEventListener("error",e=>visualErrors.push(e.message+" on "+e.lineno));</script><script>`);
  const profile = await mkdtemp(join(tmpdir(), "review-chat-"));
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
    if (name === "usage-task-receipts") {
      for (const scene of ["substrate", "replaced", "docker", "missing", "changed", "revoked", "legacy"]) {
        const check = `(async () => {
          await document.fonts.ready;
          const by = id => document.getElementById(id);
          const select = (id, value) => {
            by(id).value = value;
            by(id).dispatchEvent(new Event("change", { bubbles: true }));
          };
          select("scene", "${scene}");
          if (document.documentElement.dataset.scene !== "${scene}") return false;
          if ("${scene}" === "substrate") {
            select("outcome", "usage_missing");
            by("open-task").click();
            if (by("task-view").hidden || by("outcome").value !== "usage_missing") return false;
            by("back-to-usage").click();
          }
          if (["substrate", "replaced"].includes("${scene}")) {
            by("open-session").click();
            if (by("session-result").hidden || !by("session-result").textContent.includes(
              "${scene}" === "substrate" ? "已关闭" : "已被替换")) return false;
            by("back-to-usage").click();
          }
          const panel = document.querySelector('[data-testid="usage-receipts"]');
          if ("${scene}" === "legacy" ? panel || document.querySelector("[data-task]") : !panel) return false;
          if ("${scene}" === "docker" && (!panel.textContent.includes("Docker") ||
              !panel.textContent.includes("模型限流 · 重试时间未知") ||
              panel.querySelector("time")?.dateTime !== "2026-12-10T06:21:17.000Z")) return false;
          if ("${scene}" === "missing" && (by("outcome") || !panel.textContent.includes("未记录"))) return false;
          if ("${scene}" === "revoked" && (!panel.querySelector('[role="alert"]') || by("open-task"))) return false;
          if ("${scene}" === "changed") {
            by("export").click();
            if (by("notice").hidden) return false;
          }
          return !window.visualErrors.length && !by("usage-view").hidden && document.documentElement.scrollWidth <= innerWidth;
        })()`;
        await captureConsoleVisual(profile, origin, "usage-receipts-design", `${scene}.png`, undefined, { width: 1440, height: 900, check });
      }
      return;
    }
    if (name === "task-preview-evidence") {
      for (const [scene, action, expected] of [
        ["failure", "locate", `by("times").open && document.activeElement === by("failure") && by("preview").textContent === "不符" &&
          by("image").textContent.includes("未单独记录") && !by("times").textContent.includes("%")`],
        ["rechecked", "retry", `by("retry").hidden && by("state").textContent === "页面与接口相符" && !by("previous").hidden &&
          by("commit").textContent === by("preview").textContent && by("image").textContent.includes("未重新准备") &&
          by("stages").textContent.includes("82 ms")`],
        ["partial", "partial", 'by("state").textContent === "已记录部分证据" && by("fields").textContent === "未确认"'],
        ["queue", "waiting", 'by("state").textContent === "等待项目并发名额" && by("evidence").hidden'],
      ]) {
        const check = `(async () => {
          const by = id => document.getElementById(id);
          await document.fonts.ready;
          (by("${action}") || document.querySelector('[data-state="${action}"]')).click();
          return !window.visualErrors.length && document.documentElement.scrollWidth <= innerWidth && (${expected});
        })()`;
        await captureConsoleVisual(profile, origin, "task-preview-design", `${scene}.png`, undefined, { width: 1440, height: 900, check });
      }
      return;
    }
    for (const [scene, palette] of [["selection","light"],["pinned","dark"],["context","dark"],["left","light"]]) {
      const check = `(async()=>{
        try {
          if (window.visualErrors.length) throw Error(window.visualErrors.join("\\n"));
          await document.fonts.ready;
          ${scene === "selection" ? interactions : ""}
          theme("${palette}");
          setup("${scene}");
          await new Promise(r => requestAnimationFrame(()=>requestAnimationFrame(r)));
          ${scene === "selection" ? "await ready();" : ""}
          const frame = document.querySelector("${scene === "selection" ? "#pick" : scene === "pinned" ? "#bubble" : "#chat"}");
          if (["selection", "pinned"].includes("${scene}")) {
            document.getElementById("bubble").focus();
            const background = getComputedStyle(document.activeElement).backgroundColor;
            if (background !== getComputedStyle(document.querySelector("#reviewbar .primary")).backgroundColor) {
              throw Error("Collapsed chat lost its primary button background at keyboard focus");
            }
          }
          const box=frame.getBoundingClientRect();
          if (!box.width || !box.height || box.left<0 || box.right>innerWidth || box.bottom>innerHeight) throw Error("frame clipping");
          if ("${scene}"==="pinned" && document.getElementById("count").textContent!=="4") throw Error("missing pin");
          return { measurements: { width: box.width, height: box.height } };
        }catch(e){return String(e.stack || e)}
      })()`;
      await captureConsoleVisual(profile, origin, "review-chat-design", `${scene}-${palette}.png`, undefined,
        { width: 1440, height: 900, check });
    }
  } finally {
    child.kill();
    await exit;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}, 120_000);
