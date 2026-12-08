import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";

const FRAME_BYTES = 24 * 1024;
const MAX_LINE = Math.ceil(FRAME_BYTES / 3) * 4 + 8;
const GIT_IDLE_TIMEOUT_MS = 60_000;
const PORT = 42021;
export const AX_OWNED_GIT_URL = `http://127.0.0.1:${PORT}`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((success, failure) => { resolve = success; reject = failure; });
  return { promise, resolve, reject };
}

function parseRequest(line: string, repositories: readonly string[]) {
  const { path, method, headers } = JSON.parse(line.slice(8)) as { path?: unknown; method?: unknown; headers?: Record<string, unknown> };
  for (const repository of repositories) {
    const repo = "/" + repository.split("/").map(encodeURIComponent).join("/") + ".git";
    for (const service of ["git-upload-pack", "git-receive-pack"]) {
      const discovery = method === "GET" && path === `${repo}/info/refs?service=${service}`;
      if (discovery || (method === "POST" && path === `${repo}/${service}`)) {
        const safeHeaders: Record<string, string> = {};
        for (const name of ["git-protocol", "content-length", "content-type"]) {
          const header = headers?.[name];
          if (typeof header === "string") safeHeaders[name] = header;
        }
        if (headers?.["content-encoding"] === "gzip") safeHeaders["content-encoding"] = "gzip";
        return { path: path as string, method: method as string, headers: safeHeaders,
          write: service === "git-receive-pack", contentType: `application/x-${service}-${discovery ? "advertisement" : "result"}` };
      }
    }
  }
}

/** The exact Guest process owns a private loopback listener. Only the host's
 * bound Session may supply upstream authorization for one smart HTTP request. */
export async function startAxOwnedGit(input: {
  guest: Pick<AxGuestClient, "startProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;
  task: AxTaskRef;
  gitlabUrl: string;
  repositories: readonly string[];
  accessToken(write: boolean): Promise<string | undefined>;
  deadline: number;
  startupSignal: AbortSignal;
}) {
  const { guest, task, startupSignal } = input;
  const remainingMs = Math.ceil(input.deadline - Date.now());
  const timeoutMs = remainingMs + 15_000;
  if (!Number.isSafeInteger(timeoutMs) || remainingMs <= 0) throw new Error("AX Git Session expired");
  const origin = new URL(input.gitlabUrl);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error("AX Git requires an approved GitLab HTTP origin");
  }
  const request = origin.protocol === "https:" ? httpsRequest : httpRequest;
  const cancelled = new AbortController();
  const lifetime = AbortSignal.any([cancelled.signal, AbortSignal.timeout(timeoutMs)]);
  const expiry = AbortSignal.timeout(remainingMs);
  const exchangeSignal = AbortSignal.any([lifetime, expiry]);
  const opening = AbortSignal.any([startupSignal, AbortSignal.timeout(10_000)]);
  const process = await guest.startProcess(task, { command: ["node", "/opt/ci-agent/ax-codex-session-relay.mjs", "workspace-git", String(PORT)],
    cwd: "/workspace", stdin: true, timeoutMs }, opening);
  type Exchange = { request: ClientRequest; response: Promise<IncomingMessage>; contentType: string; idle: NodeJS.Timeout; writeFailed?: boolean };
  let exchange: Exchange | null | undefined;
  let pending = "";
  let ready = false;
  let closing: Promise<void> | undefined;
  const readiness = deferred<void>();
  const send = (line: string) => guest.writeProcessInput(task, process.processId, line + "\n", { signal: lifetime });
  const following = guest.followProcess(task, process.processId, { timeoutMs, signal: lifetime,
    async onOutput(stream, bytes) {
      if (stream !== "stdout") return;
      pending += bytes.toString("latin1");
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.length > MAX_LINE) throw new Error("AX Git request frame exceeded its limit");
        if (!ready && line === "ready " + PORT) {
          ready = true;
          readiness.resolve(undefined);
        } else if (ready && exchange === undefined && line.startsWith("request ")) {
          const target = parseRequest(line, input.repositories);
          const token = target && await input.accessToken(target.write);
          if (!target || !token || Date.now() >= input.deadline) {
            exchange = null;
            continue;
          }
          const url = new URL(origin.href.replace(/\/$/, "") + target.path);
          const upstream = deferred<IncomingMessage>();
          void upstream.promise.catch(() => {});
          const outbound = request(url, { method: target.method,
            headers: { ...target.headers, authorization: "Basic " + Buffer.from("oauth2:" + token).toString("base64") },
            signal: exchangeSignal }, reply => {
              idle.refresh();
              upstream.resolve(reply);
            });
          // A healthy pack can span many round trips to the Guest. Bound
          // stalls here and keep the absolute Session expiry independent.
          const idle = setTimeout(() => outbound.destroy(), GIT_IDLE_TIMEOUT_MS);
          idle.unref();
          outbound.once("error", upstream.reject);
          exchange = { request: outbound, response: upstream.promise, contentType: target.contentType, idle };
        } else if (exchange !== undefined && line.startsWith("data ")) {
          const encoded = line.slice(5);
          const data = Buffer.from(encoded, "base64");
          if (!data.length || data.length > FRAME_BYTES || data.toString("base64") !== encoded) throw new Error("Invalid AX Git request data");
          if (exchange && !exchange.writeFailed) {
            const outbound = exchange.request;
            exchange.writeFailed = !await new Promise<boolean>(resolve => outbound.write(data, error => resolve(!error)));
            if (exchange.writeFailed) outbound.destroy();
            else exchange.idle.refresh();
          }
        } else if (exchange !== undefined && line === "end") {
          let completion = "end";
          if (!exchange) {
            await send('response {"status":403}');
          } else {
            if (!exchange.writeFailed) exchange.request.end();
            const reply = exchange.writeFailed ? undefined : await exchange.response.catch(() => undefined);
            if (!reply || expiry.aborted || reply.statusCode !== 200 || reply.headers["content-type"] !== exchange.contentType) {
              reply?.destroy();
              await send('response {"status":502}');
            } else {
              await send("response " + JSON.stringify({ status: 200, contentType: exchange.contentType }));
              const chunks = reply[Symbol.asyncIterator]();
              while (!expiry.aborted) {
                const chunk = await chunks.next().catch(() => undefined);
                if (!chunk || chunk.done) {
                  if (!chunk || !reply.complete) completion = "abort";
                  break;
                }
                const body = chunk.value;
                exchange.idle.refresh();
                for (let offset = 0; offset < body.length && !expiry.aborted; offset += FRAME_BYTES) {
                  await send("data " + body.subarray(offset, offset + FRAME_BYTES).toString("base64"));
                  exchange.idle.refresh();
                }
              }
              if (expiry.aborted) completion = "abort";
            }
            clearTimeout(exchange.idle);
          }
          exchange = undefined;
          await send(completion);
        } else {
          throw new Error("Unexpected AX Git request frame");
        }
      }
      if (pending.length > MAX_LINE) throw new Error("AX Git request exceeded its line limit");
    },
  }).finally(() => {
    if (exchange) {
      clearTimeout(exchange.idle);
      exchange.request.destroy();
    }
  });
  void following.then(() => readiness.reject(new Error("AX Git relay stopped before readiness")), readiness.reject);
  const close = () => closing ??= (async () => {
    const deadline = setTimeout(() => cancelled.abort(new Error("AX Git relay did not confirm shutdown")), 5_000);
    deadline.unref();
    try {
      await guest.writeProcessInput(task, process.processId, "", { close: true, signal: lifetime });
      const result = await following;
      if (result.process.processId !== process.processId || result.process.state !== "PROCESS_STATE_EXITED" || result.process.exitCode !== 0) {
        throw new Error("AX Git relay exit was unconfirmed");
      }
    } catch (error) {
      await guest.stopProcess(task, process.processId).catch(() => {});
      throw error;
    } finally {
      clearTimeout(deadline);
      cancelled.abort();
    }
  })();
  const unready = () => readiness.reject(new Error("AX Git relay startup expired"));
  opening.addEventListener("abort", unready, { once: true });
  if (opening.aborted) unready();
  try { await readiness.promise; }
  catch (error) { await close().catch(() => {}); throw error; }
  finally { opening.removeEventListener("abort", unready); }
  return { close };
}
