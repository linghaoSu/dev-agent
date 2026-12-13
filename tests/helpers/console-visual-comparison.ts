import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { compareSettingsDesktop } from "./settings-desktop-comparison.ts";

const source = "docs/design/phase-four/console.html";
const expected = "796f7849594d15a3577960ed5b1e1c5de96220c18760f39d310fdc6b4cfb57a9";
const project = "ndx/frontend-engineering/vue-cli-plugins/fe-agent";
const credentials = "page=me&tab=creds";
const review = "example=!205";
const directory = "page=projects";
const skill = "page=skills&package=fe-review";
// Open Design 53 and 54 use different end dates for the same project.
const projectUsageEnd = (size: string) => size === "narrow" ? "2026-12-07" : "2026-12-10";

type Frame = {
  name: string;
  query: string;
  selector: string;
  text: string;
  click?: string;
  scope?: "queue" | "account" | "dialog" | "inspector" | "skill-file";
};

// Route and state recipe for each real console capture. Never compare an
// arbitrary similar-looking page when the matching synthetic fixture is absent.
const frames: Frame[] = [
  ...["desktop", "narrow", "desktop-light", "narrow-light"].map(name => ({
    name: "queue/" + name, query: review + (name.endsWith("-light") ? "&theme=light" : ""),
    selector: ".work-list", text: "修复空数据时的列宽抖动", scope: "queue" as const,
  })),
  { name: "shell/desktop-account", query: review, click: "#avatarBtn", selector: "#account-menu", text: "偏好", scope: "account" },
  ...["desktop", "narrow", "wide"].map(size => ({
    name: "credentials/credentials-" + size, query: credentials, selector: ".credential-list", text: "alice-copilot",
  })),
  { name: "credentials/credentials-narrow-light", query: credentials + "&theme=light",
    selector: ".credential-list", text: "alice-copilot" },
  { name: "credentials/credentials-narrow-menu", query: credentials, click: ".credential-row [data-menu-trigger]",
    selector: ".credential-more:not([hidden])", text: "删除" },
  ...["desktop", "narrow"].flatMap(size => [
    { name: "tasks/" + size + "-review-overview", query: review + "&view=detail",
      selector: ".work-inspector", text: "卸载时移除 resize 监听", scope: "inspector" as const },
    { name: "project-directory/project-list-" + size, query: directory, selector: ".project-table", text: "fe-agent" },
    { name: "usage/phase4-global-" + size, query: "page=usage&from=2026-12-01&to=2026-12-07",
      selector: ".usage-board", text: "2026-12-01 至 2026-12-07" },
    { name: "usage/phase4-project-" + size, query: "page=home&project=" + project + "&tab=usage&from=2026-12-04&to=" + projectUsageEnd(size),
      selector: ".usage-board", text: "2026-12-04 至 " + projectUsageEnd(size) },
    { name: "skills/skills-detail-" + size, query: skill, click: ".skill-example-list summary",
      selector: ".skill-example-list details[open]", text: "vue-strict" },
    { name: "skills/skills-bindings-" + size, query: skill, click: "[data-skill-bindings]",
      selector: "#skill-bindings", text: "vue-strict" },
    { name: "skills/skills-register-form-" + size, query: "page=skills&package=new", selector: "#skill-register-form", text: "来源" },
  ]),
  { name: "skills/skills-file-narrow", query: skill, click: ".skill-example-list summary",
    selector: ".skill-example-list details[open] pre", text: "首帧渲染和容器宽度变化", scope: "skill-file" },
  { name: "onboarding/connect-default-desktop", query: directory + "&connect=1", selector: "#connect[open]", text: "接入项目", scope: "dialog" },
];

// Independent of the initial 25 routes/states and one skill-file detail.
const groupFrames: Frame[] = ["desktop", "narrow", "desktop-light", "narrow-light"].map(size => ({
  name: "groups/group-" + size,
  query: "page=group&group=ndx%2Ffrontend-engineering" + (size.endsWith("-light") ? "&theme=light" : ""),
  selector: ".group-summary", text: "ndx/frontend-engineering",
}));

// Runs in a fresh Chromium document. Capture pixel distances separately from
// pass/fail assertions. A bright pixel is not proof of an incorrect layout.
async function compare(reference: string, actual: string, bounds: number[], size: number[]) {
  const canvas = document.createElement("canvas");
  const [x, y, width, height] = bounds;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const images = [];
  for (const encoded of [reference, actual]) {
    const image = new Image();
    image.src = "data:image/png;base64," + encoded;
    await image.decode();
    if (image.width !== size[0] || image.height !== size[1]) throw new Error("Mismatched viewport");
    context.drawImage(image, -x, -y);
    images.push(context.getImageData(0, 0, width, height));
  }
  const [before, after] = images;
  let changed = 0;
  let visible = 0;
  let strong = 0;
  let sum = 0;
  let peaks = 0;
  for (let i = 0; i < before.data.length; i += 4) {
    let delta = 0;
    for (let channel = i; channel < i + 3; channel++) {
      const distance = Math.abs(before.data[channel] - after.data[channel]);
      delta = Math.max(delta, distance);
      sum += distance;
    }
    if (delta) changed++;
    if (delta > 16) visible++;
    if (delta > 40) strong++;
    peaks = Math.max(peaks, delta);
    const gray = Math.round(after.data[i + 1] / 2);
    after.data[i] = delta > 16 ? 255 : gray;
    after.data[i + 1] = delta > 40 ? 54 : delta > 16 ? 177 : gray;
    after.data[i + 2] = delta > 40 ? 107 : delta > 16 ? 38 : gray;
  }
  context.putImageData(after, 0, 0);
  const pixels = width * height;
  return { diff: canvas.toDataURL().split(",")[1], pixels, changed, above16: visible, above40: strong,
    meanAbsoluteChannelError: +(sum / pixels / 3).toFixed(3), maxChannelError: peaks };
}

async function debuggerSocket(profile: string) {
  const active = join(profile, "DevToolsActivePort");
  for (let tries = 0; tries < 100; tries++) {
    const port = (await readFile(active, "utf8").catch(() => "")).split("\n")[0];
    if (!port) { await delay(50); continue; }
    const root = "127.0.0.1:" + Number(port);
    const response = await fetch("http://" + root + "/json/list", { signal: AbortSignal.timeout(2000) });
    const pages = await response.json() as { type: string; webSocketDebuggerUrl: string }[];
    const url = pages.find(p => p.type === "page")?.webSocketDebuggerUrl;
    if (!url) { await delay(50); continue; }
    if (new URL(url).host !== root) throw new Error("Unexpected Chrome debugger");
    const socket = new WebSocket(url);
    await once(socket, "open", { signal: AbortSignal.timeout(3000) });
    return socket;
  }
  throw new Error("No Chrome debugger for the design export");
}

async function collect(socket: WebSocket, reference: URL, root: string, output: string) {
  let id = 0;
  const call = async (method: string, params = {}) => {
    const signal = AbortSignal.timeout(5000);
    socket.send(JSON.stringify({ id: ++id, method, params }));
    while (true) {
      const [message] = await once(socket, "message", { signal });
      const reply = JSON.parse(message.data);
      if (reply.id !== id) continue;
      if (reply.error || reply.result.exceptionDetails || reply.result.errorText) {
        throw new Error(method + ": " + (reply.error?.message ?? reply.result.errorText ??
          reply.result.exceptionDetails?.exception?.description?.split("\n")[0] ?? "reference execution failed"));
      }
      return reply.result;
    }
  };
  const evaluate = async (expression: string) => (await call("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  })).result.value;
  const cells = [];
  for (const frame of [...frames, ...groupFrames]) {
    const current = await readFile(join(root, frame.name + ".png")).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!current) {
      cells.push({ name: frame.name, status: "missing capture" });
      continue;
    }
    const width = current.readUInt32BE(16);
    const height = current.readUInt32BE(20);
    // The review fixture captures just the detail panel. Keep desktop media
    // queries on the desktop design before taking a panel-sized CDP clip.
    const panel = frame.scope === "inspector";
    const hostWidth = panel && frame.name.includes("desktop") ? 1440 : width;
    await call("Emulation.setDeviceMetricsOverride", { width: hostWidth, height, deviceScaleFactor: 1, mobile: false });
    const url = reference.href + "?" + frame.query;
    const navigation = await call("Page.navigate", { url });
    if (navigation.errorText) throw new Error("Cannot load local reference");
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluate('location.href === ' + JSON.stringify(url) + ' && document.readyState === "complete"')) break;
      if (attempt === 99) throw new Error("Reference not ready: " + frame.name);
      await delay(20);
    }
    const geometry = await evaluate(`(async () => {
      const recipe = ${JSON.stringify(frame)};
      if (recipe.click) document.querySelector(recipe.click)?.click();
      if (recipe.scope === "inspector") {
        Object.assign(document.querySelector(recipe.selector).style, {
          position: "fixed", left: 0, top: 0, width: "${width}px", height: "${height}px", zIndex: 10,
        });
      }
      await document.fonts.ready;
      if (recipe.scope === "skill-file") document.querySelector(recipe.selector)?.scrollIntoView({ block: "center" });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const el = document.querySelector(recipe.selector);
      if (!el?.checkVisibility() || !el.textContent.includes(recipe.text)) return null;
      const rect = el.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
    })()`);
    if (!geometry) throw new Error("Wrong reference state: " + frame.name);
    const clip = panel ? { x: 0, y: 0, width, height, scale: 1 } : undefined;
    const { data } = await call("Page.captureScreenshot", { format: "png", fromSurface: true, clip });
    const bounds = frame.scope === "queue" ? [0, 0, Math.min(width, geometry[0] + geometry[2]), height]
      : frame.scope === "account" ? [width - 360, 0, 360, 155]
      : frame.scope === "dialog" || frame.scope === "skill-file" ? geometry : [0, 0, width, height];
    const input = [data, current.toString("base64"), bounds, [width, height]];
    const { diff, ...metrics } = await evaluate(`(${compare.toString()})(...${JSON.stringify(input)})`);
    const slug = frame.name.replace("/", "-");
    await writeFile(join(output, slug + "-reference.png"), Buffer.from(data, "base64"));
    await writeFile(join(output, slug + "-diff.png"), Buffer.from(diff, "base64"));
    cells.push({ name: frame.name, query: frame.query, status: "measured", viewport: [width, height], bounds, referenceBox: geometry, ...metrics });
  }
  await writeFile(join(output, "metrics.json"), JSON.stringify({ source, sha256: expected, cells: cells.slice(0, frames.length) }, null, 2));
  await writeFile(join(output, "groups.json"), JSON.stringify({ source, sha256: expected, cells: cells.slice(frames.length) }, null, 2));
  await compareSettingsDesktop(root, output, async (before, after, bounds, size) => {
    const input = [before, after, bounds, size];
    return evaluate(`(${compare.toString()})(...${JSON.stringify(input)})`);
  });
}

export default function setup() {
  return async () => {
    const root = process.env.CONSOLE_VISUAL_ARTIFACTS;
    const chrome = process.env.WEBTTY_TEST_CHROMIUM;
    if (!root || !chrome) return;
    const html = await readFile(source, "utf8");
    if (createHash("sha256").update(html).digest("hex") !== expected) throw new Error("Review the changed Open Design export");
    const output = join(root, "pixel-comparison");
    await mkdir(output, { recursive: true });
    const temp = await mkdtemp(join(tmpdir(), "console-design-"));
    const file = join(temp, "reference.html");
    const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
    await writeFile(file, html.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`)
      .replace("</head>", "<style>.proto-options { display:none!important }</style></head>"));
    const profile = join(temp, "profile");
    const child = spawn(chrome, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
      "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"], { stdio: "ignore" });
    const exited = once(child, "exit");
    let browser: WebSocket | undefined;
    try {
      browser = await debuggerSocket(profile);
      await collect(browser, pathToFileURL(file), root, output);
    } finally {
      browser?.close();
      child.kill();
      await exited;
      await rm(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}
