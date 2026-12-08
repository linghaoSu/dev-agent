import { request, type ClientRequest, type IncomingMessage } from "node:http";
import type { AxTaskRef } from "../../packages/runner/src/ax/client.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";

const frameBytes = 24 * 1024;
const maxLine = Math.ceil(frameBytes / 3) * 4 + 8;
export const guestGitPort = 42021;

/** Synthetic consumer of the existing owned Guest process stream. The trusted
 * Git adapter alone resolves the grant to upstream credentials. */
export async function startGuestGitPipe(input: {
  guest: Pick<AxGuestClient, "startProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;
  task: AxTaskRef; authorizedAdapter: URL; prefix: string; signal: AbortSignal;
}) {
  const { guest, task, authorizedAdapter, prefix, signal } = input;
  const process = await guest.startProcess(task, { command: ["node", "/opt/ci-agent/ax-codex-session-relay.mjs", "workspace-git", String(guestGitPort)],
    cwd: "/workspace", stdin: true, timeoutMs: 45_000 }, signal);
  let httpRequest: ClientRequest | undefined;
  let httpResponse: Promise<IncomingMessage> | undefined;
  let pending = "";
  let ready = false;
  let requests = 0;
  const readiness = Promise.withResolvers<void>();
  const send = (line: string) => guest.writeProcessInput(task, process.processId, line + "\n", { signal });
  const following = guest.followProcess(task, process.processId, { timeoutMs: 45_000, signal,
    async onOutput(stream, bytes) {
      if (stream !== "stdout") return;
      pending += bytes.toString("latin1");
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.length > maxLine) throw new Error("AX Git request frame exceeded its limit");
        if (!ready) {
          if (line !== "ready " + guestGitPort) throw new Error("AX Git pipe did not confirm its private listener");
          ready = true;
          readiness.resolve();
        } else if (!httpRequest && line.startsWith("request ")) {
          const { path, method, headers } = JSON.parse(line.slice(8));
          if (typeof path !== "string" || !path.startsWith(prefix + "/") || !["GET", "POST"].includes(method)) {
            throw new Error("AX Git pipe received an invalid request");
          }
          const target = new URL(path, authorizedAdapter);
          if (target.origin !== authorizedAdapter.origin) throw new Error("AX Git pipe changed its trusted adapter");
          const safeHeaders: Record<string, string> = {};
          for (const name of ["authorization", "git-protocol", "content-type", "content-length"]) {
            if (typeof headers?.[name] === "string") safeHeaders[name] = headers[name];
          }
          httpResponse = new Promise((resolve, reject) => {
            httpRequest = request(target, { method, headers: safeHeaders, signal, timeout: 25_000 }, resolve);
            httpRequest.once("error", reject);
            httpRequest.once("timeout", () => httpRequest?.destroy(new Error("AX Git adapter timed out")));
          });
          void httpResponse.catch(() => {});
        } else if (httpRequest && line.startsWith("data ")) {
          const encoded = line.slice(5);
          const bytes = Buffer.from(encoded, "base64");
          if (!bytes.length || bytes.length > frameBytes || bytes.toString("base64") !== encoded) throw new Error("Invalid AX Git request data");
          await new Promise<void>((resolve, reject) => httpRequest!.write(bytes, error => error ? reject(error) : resolve()));
        } else if (httpRequest && line === "end") {
          httpRequest.end();
          const reply = await httpResponse!;
          await send("response " + JSON.stringify({ status: reply.statusCode, contentType: reply.headers["content-type"],
            challenge: reply.headers["www-authenticate"] }));
          for await (const bytes of reply) {
            for (let offset = 0; offset < bytes.length; offset += frameBytes) {
              await send("data " + bytes.subarray(offset, offset + frameBytes).toString("base64"));
            }
          }
          httpRequest = undefined;
          httpResponse = undefined;
          requests++;
          await send("end");
        } else {
          throw new Error("Unexpected AX Git request frame");
        }
      }
      if (pending.length > maxLine) throw new Error("AX Git request exceeded its line limit");
    },
  });
  void following.then(() => readiness.reject(new Error("AX Git pipe stopped before readiness")), readiness.reject);
  try {
    await readiness.promise;
  } catch (error) {
    await guest.stopProcess(task, process.processId).catch(() => {});
    throw error;
  }
  return { requests: () => requests, async close() {
    try {
      await guest.writeProcessInput(task, process.processId, "", { close: true });
      const result = await following;
      if (result.process.processId !== process.processId || result.process.state !== "PROCESS_STATE_EXITED" || result.process.exitCode !== 0) {
        throw new Error("AX Git pipe exit was unconfirmed");
      }
    } catch (error) {
      await guest.stopProcess(task, process.processId).catch(() => {});
      throw error;
    } finally {
      httpRequest?.destroy();
    }
  } };
}
