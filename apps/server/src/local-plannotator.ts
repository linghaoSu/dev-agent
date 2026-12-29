import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";

import type { PlannotatorAnnotation } from "./plan-artifacts.ts";

const LOCAL_HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 15_000;
const OUTPUT_LIMIT = 16_000;

export interface LocalPlannotatorAnnotationInput {
  artifactId: string;
  executable: string;
  sourcePath: string;
  publicBaseUrl: string;
}

export interface LocalPlannotatorSession {
  artifactId: string;
  localBaseUrl: string;
  proxyUrl: string;
  port: number;
}

interface RunningLocalPlannotatorSession extends LocalPlannotatorSession {
  process: ChildProcess;
  output: string;
}

export class LocalPlannotatorProxy {
  private readonly sessions = new Map<string, RunningLocalPlannotatorSession>();

  async startAnnotation(input: LocalPlannotatorAnnotationInput): Promise<PlannotatorAnnotation> {
    const port = await findAvailablePort();
    // Stop after the await so a session registered while we waited is not orphaned.
    this.stop(input.artifactId);
    const proxyUrl = buildLocalPlannotatorProxyUrl(input.publicBaseUrl, input.artifactId);
    const child = spawn(input.executable, [
      "annotate",
      input.sourcePath,
      "--gate",
      "--json",
      "--no-jina",
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PLANNOTATOR_REMOTE: "0",
        PLANNOTATOR_SHARE: "disabled",
        PLANNOTATOR_AI: "disabled",
        PLANNOTATOR_BROWSER: "none",
        PLANNOTATOR_PORT: String(port),
      },
    });
    const session: RunningLocalPlannotatorSession = {
      artifactId: input.artifactId,
      localBaseUrl: `http://${LOCAL_HOST}:${port}`,
      proxyUrl,
      port,
      process: child,
      output: "",
    };
    this.sessions.set(input.artifactId, session);
    child.stdout?.on("data", (chunk) => {
      session.output = appendBoundedOutput(session.output, String(chunk));
    });
    child.stderr?.on("data", (chunk) => {
      session.output = appendBoundedOutput(session.output, String(chunk));
    });
    child.on("close", () => {
      if (this.sessions.get(input.artifactId)?.process === child) {
        this.sessions.delete(input.artifactId);
      }
    });

    try {
      await waitForTcpPort(port, child, () => session.output);
    } catch (error) {
      this.stop(input.artifactId);
      throw error;
    }

    return {
      url: proxyUrl,
      json: {
        url: proxyUrl,
        localUrl: `http://localhost:${port}`,
        mode: "local-proxy",
      },
    };
  }

  getSession(artifactId: string): LocalPlannotatorSession | undefined {
    const session = this.sessions.get(artifactId);
    if (!session) {
      return undefined;
    }
    return {
      artifactId: session.artifactId,
      localBaseUrl: session.localBaseUrl,
      proxyUrl: session.proxyUrl,
      port: session.port,
    };
  }

  stop(artifactId: string): void {
    const session = this.sessions.get(artifactId);
    if (!session) {
      return;
    }
    this.sessions.delete(artifactId);
    session.process.kill("SIGTERM");
  }

  close(): void {
    for (const artifactId of this.sessions.keys()) {
      this.stop(artifactId);
    }
  }
}

export function buildLocalPlannotatorProxyUrl(publicBaseUrl: string, artifactId: string): string {
  const base = new URL(publicBaseUrl);
  base.pathname = joinUrlPath(base.pathname, "web", "plannotator", artifactId, "");
  base.search = "";
  base.hash = "";
  return base.toString();
}

function appendBoundedOutput(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > OUTPUT_LIMIT ? next.slice(next.length - OUTPUT_LIMIT) : next;
}

function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, LOCAL_HOST, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port);
          return;
        }
        reject(new Error("Unable to allocate a local Plannotator port"));
      });
    });
  });
}

function waitForTcpPort(
  port: number,
  child: ChildProcess,
  output: () => string,
): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      child.off("close", onClose);
      child.off("error", onError);
    };
    const onClose = (code: number | null): void => {
      cleanup();
      reject(new Error(`Local Plannotator exited before it was ready with code ${code ?? 1}: ${output().trim()}`));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const poll = (): void => {
      const socket = net.connect({ host: LOCAL_HOST, port });
      socket.once("connect", () => {
        socket.destroy();
        cleanup();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - startedAt > READY_TIMEOUT_MS) {
          cleanup();
          reject(new Error(`Local Plannotator did not become ready within ${READY_TIMEOUT_MS}ms: ${output().trim()}`));
          return;
        }
        timer = setTimeout(poll, 100);
      });
    };
    child.once("close", onClose);
    child.once("error", onError);
    poll();
  });
}

function joinUrlPath(basePath: string, ...parts: string[]): string {
  const base = basePath.replace(/\/+$/, "");
  const suffix = parts.map((part) => part ? encodeURIComponent(part) : "").join("/");
  return `${base}/${suffix}`.replace(/^\/?/, "/");
}
