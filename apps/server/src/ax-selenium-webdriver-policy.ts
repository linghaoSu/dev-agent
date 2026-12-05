const sessionPrefix = /^\/session\/([a-f0-9]{32})(\/.*)?$/u;
// ChromeDriver uses f.<frame>.d.<loader>.e.<backend-node> for modern element IDs.
const chromeElementId = /f\.[a-zA-Z0-9]+\.d\.[a-zA-Z0-9]+\.e\.[0-9]+/u;
const element = `element/(?:[a-zA-Z0-9_-]+|${chromeElementId.source})`;

// The Selenium CLI's standard WebDriver commands and explicit browser window
// selection. Vendor CDP and BiDi paths use no wildcard or fallback.
const allowedPaths: Readonly<Record<string, RegExp>> = {
  GET: new RegExp(`^/(?:url|title|source|window|screenshot|${element}/(?:text|screenshot))$`, "u"),
  POST: new RegExp(`^/(?:url|element|execute/sync|actions|se/log|log|window(?:/rect|/new)?|cookie|${element}/(?:clear|value|click))$`, "u"),
  DELETE: /^(?:|\/cookie)$/u,
};

export function seleniumWebDriverCommand(method: string, path: string): { sessionId: string; screenshot: boolean } | undefined {
  const parsed = sessionPrefix.exec(path);
  if (!parsed || !Object.hasOwn(allowedPaths, method)) return undefined;
  const [, sessionId, suffix = ""] = parsed;
  if (!sessionId || !allowedPaths[method]?.test(suffix)) return undefined;
  return { sessionId, screenshot: method === "GET" && suffix.endsWith("/screenshot") };
}

/** Grid can advertise a container-local hostname. Retain only a supported
 * path for this exact session and use the trusted allocator's authority. */
export function upstreamCdp(grid: string, id: string, candidate: unknown): URL | undefined {
  if (typeof candidate !== "string") return undefined;
  try {
    const offered = new URL(candidate);
    if (!["ws:", "wss:"].includes(offered.protocol) || offered.username || offered.password || offered.search || offered.hash ||
        ![`/session/${id}/se/cdp`, `/wd/hub/session/${id}/se/cdp`].includes(offered.pathname)) return undefined;
    const upstream = new URL(offered.pathname, grid);
    if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password) return undefined;
    upstream.protocol = upstream.protocol === "https:" ? "wss:" : "ws:";
    return upstream;
  } catch {
    return undefined;
  }
}

export function brokerCdpUrl(url: string, sessionId: string): string | undefined {
  try {
    const endpoint = new URL(url);
    if (["ws:", "wss:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
        endpoint.pathname.endsWith(`/session/${sessionId}/se/cdp`)) return endpoint.href;
  } catch {
    // A deployment whose control URL is invalid must not advertise CDP.
  }
  return undefined;
}
