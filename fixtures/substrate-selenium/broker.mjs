import { createServer } from "node:http";

// Isolated CI broker. Its grants come from the fixture operator, never from
// a browser artifact or a WebDriver request body.
const grid = "http://substrate-selenium-grid:4444/wd/hub";
const bindings = new Map([
  [process.env.PRIMARY_TASK_GRANT, { task: "primary", state: "new" }],
  [process.env.OTHER_TASK_GRANT, { task: "other", state: "new" }],
]);
if (bindings.size !== 2 || [...bindings.keys()].some((key) => !/^[a-f0-9]{48}$/.test(key))) {
  throw new Error("Expected distinct task grants");
}

function reject(response, status, message) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ value: { error: message } }));
}

createServer(async (request, response) => {
  const matched = /^\/([a-f0-9]{48})\/wd\/hub(\/(?:status|session(?:\/[a-f0-9]{32}(?:\/(?!\.{1,2}(?:\/|$))[a-zA-Z0-9_.-]+)*)?))$/.exec(request.url);
  const binding = matched && bindings.get(matched[1]);
  if (!binding) return reject(response, 404, "unknown command");
  const endpoint = matched[2];
  const create = endpoint === "/session" && request.method === "POST";
  const command = /^\/session\/([a-f0-9]{32})(?:\/|$)/.exec(endpoint);
  const close = command && request.method === "DELETE" && endpoint === `/session/${command[1]}`;
  if (create) {
    if (binding.state !== "new") return reject(response, 409, "session already requested");
    binding.state = "requested";
  } else if (command) {
    if (binding.state !== "active" || binding.session !== command[1]) {
      return reject(response, 404, "invalid session id");
    }
    if (close) binding.state = "closing";
  } else if (endpoint !== "/status" || request.method !== "GET") {
    return reject(response, 404, "unknown command");
  }

  try {
    const hasBody = request.method === "POST";
    const upstream = await fetch(grid + endpoint, {
      method: request.method,
      body: hasBody ? request : undefined,
      duplex: hasBody ? "half" : undefined,
      headers: hasBody ? { "Content-Type": "application/json" } : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (create && upstream.ok) {
      const session = JSON.parse(bytes).value?.sessionId;
      if (!/^[a-f0-9]{32}$/.test(session)) return reject(response, 502, "missing session identity");
      binding.session = session;
      binding.state = "active";
      console.log(JSON.stringify({ task: binding.task, session, event: "bound" }));
    }
    if (close && upstream.ok) {
      binding.state = "closed";
      console.log(JSON.stringify({ task: binding.task, session: binding.session, event: "closed" }));
    }
    response.writeHead(upstream.status, { "Content-Type": "application/json" });
    response.end(bytes);
  } catch {
    // A lost reply leaves an uncertain request fenced until fixture teardown.
    reject(response, 502, "Grid request failed");
  }
}).listen(4444, "0.0.0.0");
