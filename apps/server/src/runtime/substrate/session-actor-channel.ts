import { Agent, request as requestHttps } from "node:https";
import { z } from "zod";

class InterruptedResponse extends Error {}

const endpoint = "/ci-agent/session";
const packetLimit = 128 * 1024;
const name = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const capability = /^[A-Za-z0-9_-]{43}$/;
const counter = z.number().int().safe().nonnegative();
const uuid = z.string().uuid();
const status = z.enum(["idle", "active", "unknown"]);
const reply = z.object({
  actorUid: uuid, sessionId: uuid, generation: uuid,
}).strict();
const frameBatch = reply.extend({
  offset: counter,
  chunks: z.array(z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/)).max(32),
  exited: z.boolean(),
});
const activity = reply.extend({
  sequence: counter.positive(), inputRevision: counter, main: status, descendants: status, pendingInput: z.boolean(),
});
const inputReceipt = reply.extend({ inputRevision: counter });
const turnUuid = uuid.refine(id => id !== "00000000-0000-0000-0000-000000000000");
const turnText = z.string().max(16_384).refine(text => text.trim() !== "");
const completedTurn = reply.extend({
  turnId: turnUuid, threadId: turnUuid, preview: z.object({ text: turnText, answer: turnText }).strict(),
});
const stopReceipt = reply.extend({ stopped: z.literal(true) });
const size = z.object({ cols: z.number().int().min(2).max(500), rows: z.number().int().min(2).max(400) });
const resizeReceipt = reply.extend(size.shape);

type Operation = "turn" | "output" | "input" | "activity" | "resize" | "stop";

export interface SessionActorEndpoint {
  origin: string;
  tls: { ca: Buffer; cert: Buffer; key: Buffer };
}

export interface SessionActorBinding {
  atespace: string;
  actorName: string;
  actorUid: string;
  sessionId: string;
  generation: string;
  capability: string;
}

export interface SessionActorChannelOptions {
  endpoint: SessionActorEndpoint;
  binding: SessionActorBinding;
  assertAccess(operation: Operation, signal: AbortSignal): Promise<void>;
  /** Absent for background observers and all openings without a turn-selection grant. */
  authorizeTurn?(signal: AbortSignal): Promise<boolean>;
}

/** The CI Agent server alone contacts the native Actor ingress router using client mTLS. */
export class SessionActorChannel {
  private readonly agent: Agent;
  private readonly origin: URL;
  private turnBoot?: boolean;
  get supportsTurns(): boolean { return this.turnBoot === true; }

  constructor(private readonly config: SessionActorChannelOptions) {
    const origin = URL.parse(config.endpoint.origin);
    if (!origin || origin.protocol !== "https:" || origin.origin !== config.endpoint.origin ||
      !name.test(config.binding.atespace) || !name.test(config.binding.actorName) ||
      !uuid.safeParse(config.binding.actorUid).success || !uuid.safeParse(config.binding.sessionId).success ||
      !uuid.safeParse(config.binding.generation).success ||
      !capability.test(config.binding.capability)) {
      throw new Error("Invalid Substrate Session routing configuration");
    }
    this.origin = origin;
    this.agent = new Agent({ ...config.endpoint.tls, minVersion: "TLSv1.2",
      rejectUnauthorized: true, keepAlive: true, maxSockets: 4 });
  }

  async output(after: number, signal: AbortSignal) {
    if (!counter.safeParse(after).success) throw new Error("Invalid Session output offset");
    // The Actor retains a byte range. Only an interrupted read can be replayed,
    // from exactly the same cursor, after checking the current opening again.
    let acknowledged = false;
    const read = () => this.call("output", { after }, signal, value => { acknowledged = value; });
    const page = frameBatch.parse(await read().catch(error => {
      if (!(error instanceof InterruptedResponse) || signal.aborted) throw error;
      return read();
    }));
    const chunks = page.chunks.map(chunk => Buffer.from(chunk, "base64"));
    if (page.offset !== after + chunks.reduce((size, chunk) => size + chunk.length, 0)) {
      throw new Error("Substrate Session output sequence changed");
    }
    // Only a valid first foreground page may establish support. A legacy
    // opening cannot gain it later, even after a router or image change.
    if (this.config.authorizeTurn) {
      const live = !signal.aborted && !page.exited && acknowledged;
      this.turnBoot = (this.turnBoot ?? (after === 0)) && live;
    }
    return { ...page, chunks };
  }

  async input(inputRevision: number, data: Buffer, signal: AbortSignal) {
    if (!counter.positive().safeParse(inputRevision).success || data.length > 64 * 1024 || !data.length) {
      throw new Error("Invalid Substrate Session input");
    }
    const accepted = inputReceipt.parse(await this.call("input", { inputRevision, data: data.toString("base64") }, signal));
    if (accepted.inputRevision !== inputRevision) throw new Error("Session PTY input is unconfirmed");
    return accepted;
  }

  async activity(signal: AbortSignal) {
    return activity.parse(await this.call("activity", {}, signal));
  }

  /** One explicit read, never part of polling or transport retries. */
  async readLatestCompletedTurn(signal: AbortSignal, expectedTurnId?: string) {
    if (!this.supportsTurns || !this.config.authorizeTurn || (expectedTurnId !== undefined && !turnUuid.safeParse(expectedTurnId).success)) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
    try {
      if (deadline.aborted || !await this.config.authorizeTurn(deadline) || !this.supportsTurns) return;
      const raw = await this.call("turn", expectedTurnId === undefined ? {} : { expectedTurnId }, deadline);
      const response = completedTurn.safeParse(raw);
      if (!response.success || (expectedTurnId !== undefined && response.data.turnId !== expectedTurnId)) return;
      await this.config.assertAccess("turn", deadline);
      if (!await this.config.authorizeTurn(deadline) || !this.supportsTurns || deadline.aborted) return;
      const { threadId, turnId, preview } = response.data;
      return { threadId, turnId, preview };
    } catch {
      // Do not expose any transport, schema or authorization details.
      return;
    }
  }

  async resize(cols: number, rows: number, signal: AbortSignal) {
    const requested = size.parse({ cols, rows });
    const receipt = resizeReceipt.parse(await this.call("resize", requested, signal));
    if (receipt.cols !== requested.cols || receipt.rows !== requested.rows) throw new Error("Invalid Session PTY geometry");
    return { cols: receipt.cols, rows: receipt.rows };
  }

  async stop(signal: AbortSignal) {
    return stopReceipt.parse(await this.call("stop", {}, signal));
  }

  close(): void { this.turnBoot = false; this.agent.destroy(); }

  private async call(operation: Operation, arguments_: Record<string, unknown>, parent: AbortSignal,
    acknowledge?: (supported: boolean) => void): Promise<unknown> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(operation === "stop" ? 8000 : 4500)]);
    await this.config.assertAccess(operation, signal);
    signal.throwIfAborted();
    const { sessionId, actorUid, actorName, atespace, generation, capability } = this.config.binding;
    const body = JSON.stringify({ sessionId, actorUid, generation, ...arguments_ });
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Substrate Session transport failed"));
      const interrupted = () => reject(new InterruptedResponse("Substrate Session transport interrupted"));
      const request = requestHttps(new URL(`${endpoint}/${operation}`, this.origin), {
        method: "POST", signal, agent: this.agent,
        headers: {
          "ate-target-actor": `${atespace}/${actorName}`, Authorization: `Bearer ${capability}`,
          "content-type": "application/json", "content-length": Buffer.byteLength(body),
        },
      }, response => {
        if (response.statusCode !== 200) {
          if ([502, 503, 504].includes(response.statusCode ?? 0)) interrupted();
          else fail();
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("error", interrupted).on("aborted", interrupted).on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > packetLimit) { fail(); response.destroy(); }
          else chunks.push(chunk);
        }).on("end", () => {
          try {
            const raw = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
            if (raw?.actorUid !== actorUid || raw.sessionId !== sessionId || raw.generation !== generation) throw new Error("Wrong Session binding");
            acknowledge?.(response.headers?.["x-ci-agent-session-turn"] === "v1");
            resolve(raw);
          } catch { fail(); }
        });
      });
      request.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNRESET" || error.code === "EPIPE" || error.code === "ETIMEDOUT") interrupted();
        else fail();
      });
      request.end(body);
    });
  }
}
