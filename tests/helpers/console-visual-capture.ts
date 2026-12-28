import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.env.CONSOLE_VISUAL_ARTIFACTS;

/** Enable CDP on Chromium's loopback interface only for synthetic CI fixtures. */
export const consoleVisualChromeArgs = root ? ["--remote-debugging-port=0"] : [];

/**
 * Save a rendered fixture after its browser-side ready signal. The profile
 * belongs to the fixture's Chromium process, and only a page at the fixture
 * origin is eligible. No production session or browser profile participates.
 */
export async function captureConsoleVisual(
  profile: string, fixtureOrigin: string, area: string, screenshotName: string,
  clip?: { x: number; y: number; width: number; height: number },
  viewport?: { width: number; height: number; scrollTo?: string; hover?: string; clickAfterCapture?: string; check?: string },
): Promise<void> {
  if (!root) return;
  if (!/^[a-z0-9-]+$/.test(area) || !/^[a-z0-9-]+\.png$/.test(screenshotName) ||
      new URL(fixtureOrigin).hostname !== "127.0.0.1") {
    throw new Error("Console screenshots require a loopback fixture and a simple PNG filename");
  }
  const portText = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]!;
  const cdpOrigin = `http://127.0.0.1:${Number(portText)}`;
  const response = await fetch(`${cdpOrigin}/json/list`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Chrome debugger listing failed: ${response.status}`);
  const targets = await response.json() as Array<{ type: string; subtype?: string; url: string; webSocketDebuggerUrl?: string }>;
  const pages = targets.filter(({ type, subtype, url }) => type === "page" && !subtype && url.startsWith(`${fixtureOrigin}/`));
  if (pages.length !== 1) throw new Error(`${area}/${screenshotName}: expected one fixture page, found ${pages.length}`);
  const target = pages[0];
  const socketUrl = target?.webSocketDebuggerUrl;
  if (!socketUrl || new URL(socketUrl).host !== new URL(cdpOrigin).host) {
    throw new Error("No Chrome debugger target for the synthetic console fixture");
  }

  const browser = new WebSocket(socketUrl);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let measurements: Record<string, number> | undefined;
  try {
    const png = await new Promise<string>((resolve, reject) => {
      let pending = "Chrome debugger connection";
      let click: { x: number; y: number } | undefined;
      let captured = "";
      const failure = (reason: string) => new Error(`${area}/${screenshotName} (${pending}): ${reason}`);
      timer = setTimeout(() => reject(failure("Console screenshot capture timed out")), 5_000);
      browser.addEventListener("error", () => reject(new Error("Chrome debugger connection failed")), { once: true });
      browser.addEventListener("close", () => reject(new Error("Chrome debugger closed before capturing the screenshot")), { once: true });
      const send = (id: number, method: string, params: object) => {
        pending = method;
        browser.send(JSON.stringify({ id, method, params }));
      };
      const capture = () => send(1, "Page.captureScreenshot", {
        format: "png", fromSurface: true, ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
      });
      // A ready receipt can precede Chrome activating the new top-level page.
      // Activate and check that target on this socket before resizing it.
      browser.addEventListener("open", () => send(6, "Page.bringToFront", {}), { once: true });
      browser.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as {
          id?: number; result?: { data?: string; result?: {
            value?: boolean | string | { x: number; y: number } | { measurements: Record<string, number> };
          } }; error?: { message?: string };
        };
        if (message.error) return reject(failure(message.error.message ?? "Chrome debugger command failed"));
        if (message.id === 6) return send(7, "Runtime.evaluate", {
          expression: `new Promise(resolve => requestAnimationFrame(() => resolve(
            window === window.top && location.origin === ${JSON.stringify(fixtureOrigin)} &&
            !document.prerendering && document.visibilityState === "visible"
          )))`,
          awaitPromise: true, returnByValue: true,
        });
        if (message.id === 7) {
          if (message.result?.result?.value !== true) return reject(failure("The fixture is not the active top-level page"));
          if (!viewport) return capture();
          return send(2, "Emulation.setDeviceMetricsOverride", {
            width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false,
          });
        }
        if (message.id === 2) return send(3, "Runtime.evaluate", {
          expression: `
            ${viewport?.scrollTo ? `document.querySelector(${JSON.stringify(viewport.scrollTo)}).scrollIntoView({ block: "center" });` : ""}
            new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(${viewport?.hover ? `(() => {
              const target = document.querySelector(${JSON.stringify(viewport.hover)}).getBoundingClientRect();
              return { x: target.left + target.width / 2, y: target.top + target.height / 2 };
            })()` : viewport?.check ?? "true"}))))
          `,
          awaitPromise: true,
          returnByValue: true,
        });
        if (message.id === 3 && viewport?.hover) {
          const point = message.result?.result?.value;
          if (!point || typeof point !== "object" || !("x" in point)) return reject(new Error("Console hover target was unavailable"));
          return send(4, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
        }
        if (message.id === 4 && viewport?.clickAfterCapture) return send(11, "Runtime.evaluate", {
          expression: `new Promise(resolve => {
            const start = performance.now();
            const locate = () => {
              const button = document.querySelector(${JSON.stringify(viewport.clickAfterCapture)});
              if (button && getComputedStyle(button).visibility === "visible") {
                const rect = button.getBoundingClientRect();
                const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
                if (button.contains(document.elementFromPoint(x, y))) return resolve({ x, y });
              }
              if (performance.now() - start > 2500) return resolve(false);
              requestAnimationFrame(locate);
            };
            locate();
          })`,
          awaitPromise: true, returnByValue: true,
        });
        if (message.id === 11) {
          const point = message.result?.result?.value;
          if (!point || typeof point !== "object" || !("x" in point)) return reject(failure("Hover did not reveal a clickable target"));
          click = point;
          return send(12, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
        }
        if (message.id === 4 || message.id === 12) return send(5, "Runtime.evaluate", {
          expression: `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(${viewport?.check ?? "true"}))))`,
          awaitPromise: true, returnByValue: true,
        });
        if (message.id === 3 || message.id === 5) {
          const result = message.result?.result?.value;
          if (result && typeof result === "object" && "measurements" in result) {
            measurements = result.measurements;
          } else if (result !== true) {
            if (typeof result === "string") return reject(failure(result));
            // Read geometry only from this loopback fixture. Do not capture
            // text, field values or the contents of browser storage.
            return send(8, "Runtime.evaluate", {
              expression: `JSON.stringify({
                language: document.documentElement.lang, viewport: [innerWidth, innerHeight],
                widths: Object.fromEntries(["html", ".nav-list", ".topbar", ".view-scroll", ".project-table-wrap"]
                  .map(selector => {
                    const element = document.querySelector(selector);
                    return [selector, element && [element.clientWidth, element.scrollWidth]];
                  })),
              })`,
              returnByValue: true,
            });
          }
          return capture();
        }
        if (message.id === 8) return reject(failure(`Console viewport layout assertion failed ${message.result?.result?.value}`));
        if (message.id === 9 && click) return send(10, "Input.dispatchMouseEvent", { type: "mouseReleased", ...click, button: "left", clickCount: 1 });
        if (message.id === 10) return resolve(captured);
        if (message.id !== 1) return;
        if (message.result?.data && click) {
          captured = message.result.data;
          return send(9, "Input.dispatchMouseEvent", { type: "mousePressed", ...click, button: "left", clickCount: 1 });
        }
        if (message.result?.data) resolve(message.result.data);
        else reject(new Error("Chrome returned no screenshot"));
      });
    });
    const directory = join(root, area);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, screenshotName), Buffer.from(png, "base64"));
    if (measurements) await writeFile(join(directory, screenshotName.replace(/\.png$/, ".json")), JSON.stringify(measurements));
  } finally {
    clearTimeout(timer);
    browser.close();
  }
}
