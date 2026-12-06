import { once } from "node:events";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import type { RetainedDockerEngine } from "@ci-agent/runner";
import { createTaskRedactor } from "@ci-agent/shared";
import {
  captureRetainedExecOutput,
  createRetainedExecReceipts,
  retainedExecCommandHash,
  type RetainedExecBinding,
} from "./retained-exec-receipt.ts";

const capturePath = "/retained-exec";
const maxRequestBytes = 8 * 1024 * 1024;
type Output = (stream: "stdout" | "stderr", bytes: Buffer) => void | Promise<void>;

interface CaptureRequest {
  binding: RetainedExecBinding;
  prompt: string;
  redaction: { secrets: string[]; patterns: boolean };
}

type CaptureFrame = { stream: "stdout" | "stderr"; bytes: string } | { exitCode: number };

type CaptureEngine = Pick<RetainedDockerEngine, "inspectContainer" | "inspectExec"> & {
  runAttachedOutput(id: string, options: { stdin: string; signal: AbortSignal }, output: Output): Promise<void>;
};

async function readRequest(request: IncomingMessage): Promise<CaptureRequest> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxRequestBytes) throw new Error("Retained exec capture request exceeded its budget");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CaptureRequest;
  if (!value?.binding || typeof value.prompt !== "string" || typeof value.redaction?.patterns !== "boolean" ||
      !Array.isArray(value.redaction.secrets) || value.redaction.secrets.some(secret => typeof secret !== "string")) {
    throw new Error("Invalid retained exec capture request");
  }
  return value;
}

/** Use only on the capture service's private Unix socket. The claim checks the
 * persisted execution and belongs to the capture service, before Engine Start. */
export function retainedExecCaptureHandler(input: {
  engine: CaptureEngine;
  receipts: Pick<ReturnType<typeof createRetainedExecReceipts>, "publish">;
  claim: (binding: RetainedExecBinding) => Promise<boolean>;
  signal: AbortSignal;
  outputLimit?: number;
}): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (req, response) => {
    if (req.method !== "POST" || req.url !== capturePath) {
      response.writeHead(404).end();
      return;
    }
    const client = new AbortController();
    response.once("close", () => client.abort());
    async function send(frame: CaptureFrame) {
      if (client.signal.aborted) return;
      if (!response.write(JSON.stringify(frame) + "\n")) {
        await once(response, "drain", { signal: client.signal }).catch(error => {
          if (!client.signal.aborted) throw error;
        });
      }
    }
    try {
      const { binding, prompt, redaction } = await readRequest(req);
      if (!await input.claim(binding)) {
        response.writeHead(409).end();
        return;
      }

      const [container, execution] = await Promise.all([
        input.engine.inspectContainer(binding.containerId), input.engine.inspectExec(binding.execId),
      ]);
      if (container.Id !== binding.containerId || container.Image !== binding.imageId ||
          execution.ID !== binding.execId || execution.ContainerID !== binding.containerId || execution.Running ||
          retainedExecCommandHash([execution.ProcessConfig.entrypoint, ...execution.ProcessConfig.arguments]) !== binding.commandHash) {
        throw new Error("Retained exec startup identity changed");
      }

      if (!client.signal.aborted) response.writeHead(200, { "Content-Type": "application/x-ndjson" }).flushHeaders();
      const capture = captureRetainedExecOutput((stream, data) => send({ stream, bytes: data.toString("base64") }), input.outputLimit);
      await input.engine.runAttachedOutput(binding.execId, { stdin: prompt, signal: input.signal }, capture.observe);
      const exit = await input.engine.inspectExec(binding.execId);
      if (exit.ID !== binding.execId || exit.ContainerID !== binding.containerId || exit.Running ||
          !Number.isInteger(exit.ExitCode) || exit.ExitCode < 0 || exit.ExitCode > 255) {
        throw new Error("Retained exec exit is unconfirmed");
      }
      const output = capture.result();
      if (output) await input.receipts.publish(binding, output, exit.ExitCode, createTaskRedactor(redaction));
      await send({ exitCode: exit.ExitCode });
      if (!client.signal.aborted) response.end();
    } catch {
      if (client.signal.aborted) return;
      if (!response.headersSent) response.writeHead(503).end();
      else response.destroy();
    }
  };
}

/** Disconnecting drops the live stream. The independent service retains the
 * Engine attachment and can seal the receipt for the replacement Worker. */
export async function captureRetainedExecThroughSocket(
  socketPath: string, input: CaptureRequest, signal: AbortSignal, output: Output,
): Promise<number> {
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > maxRequestBytes) throw new Error("Retained exec capture request exceeded its budget");
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      socketPath, path: capturePath, method: "POST", signal, agent: false,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error("Retained exec capture was not accepted");
  }
  const frames = createInterface({ input: response, crlfDelay: Infinity });
  let receivedExit: number | undefined;
  for await (const line of frames) {
    const frame = JSON.parse(line) as CaptureFrame;
    if ("exitCode" in frame) receivedExit = frame.exitCode;
    else await output(frame.stream, Buffer.from(frame.bytes, "base64"));
  }
  signal.throwIfAborted();
  if (!response.complete || receivedExit === undefined) throw new Error("Retained exec capture exit was not received");
  return receivedExit;
}
