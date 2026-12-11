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
  viewport?: { width: number; height: number; scrollTo?: string; check?: string; fixtureRoute?: string; captureTimeoutMs?: number },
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
  const targets = await response.json() as Array<{ type: string; url: string; webSocketDebuggerUrl?: string }>;
  const expectedUrl = viewport?.fixtureRoute ? new URL(viewport.fixtureRoute, fixtureOrigin).href : undefined;
  const target = targets.find(({ type, url }) => type === "page" && url.startsWith(`${fixtureOrigin}/`)
    && (!expectedUrl || expectedUrl === url));
  const socketUrl = target?.webSocketDebuggerUrl;
  if (!socketUrl || new URL(socketUrl).host !== new URL(cdpOrigin).host) {
    throw new Error("No Chrome debugger target for the synthetic console fixture");
  }

  const browser = new WebSocket(socketUrl);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const png = await new Promise<string>((resolve, reject) => {
      let stage = "connect";
      timer = setTimeout(() => reject(new Error(`${screenshotName}: Chrome timed out during ${stage}`)), viewport?.captureTimeoutMs ?? 5_000);
      browser.addEventListener("error", () => reject(new Error("Chrome debugger connection failed")), { once: true });
      browser.addEventListener("close", () => reject(new Error("Chrome debugger closed before capturing the screenshot")), { once: true });
      const send = (id: number, method: string, params: object) => browser.send(JSON.stringify({ id, method, params }));
      const capture = () => {
        stage = "screenshot";
        send(1, "Page.captureScreenshot", {
          format: "png", fromSurface: true, ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
        });
      };
      const resize = () => {
        if (!viewport) return capture();
        stage = "viewport";
        send(2, "Emulation.setDeviceMetricsOverride", {
          width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false,
        });
      };
      browser.addEventListener("open", () => {
        if (!expectedUrl) return resize();
        stage = "activate page";
        send(4, "Page.bringToFront", {});
      }, { once: true });
      browser.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { data?: string; result?: { value?: boolean } }; error?: { message?: string } };
        if (message.error) return reject(new Error(`${screenshotName}: ${stage}: ${message.error.message ?? "Chrome debugger command failed"}`));
        if (message.id === 4) return resize();
        if (message.id === 2) {
          stage = "layout";
          return send(3, "Runtime.evaluate", {
            expression: `
              ${viewport?.scrollTo ? `document.querySelector(${JSON.stringify(viewport.scrollTo)}).scrollIntoView({ block: "center" });` : ""}
              new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(${viewport?.check ?? "true"}))))
            `,
            awaitPromise: true,
            returnByValue: true,
          });
        }
        if (message.id === 3) {
          if (message.result?.result?.value !== true) return reject(new Error("Console viewport layout assertion failed"));
          return capture();
        }
        if (message.id !== 1) return;
        if (message.result?.data) resolve(message.result.data);
        else reject(new Error("Chrome returned no screenshot"));
      });
    });
    const directory = join(root, area);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, screenshotName), Buffer.from(png, "base64"));
  } finally {
    clearTimeout(timer);
    browser.close();
  }
}
