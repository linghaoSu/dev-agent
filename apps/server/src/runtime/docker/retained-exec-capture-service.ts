import { once } from "node:events";
import { PrismaClient } from "@prisma/client";
import { prepareDockerRetainedExecAssembly } from "./retained-exec-assembly.ts";

const workspaceRoot = process.env.WORKSPACE_ROOT;
if (!workspaceRoot) throw new Error("Docker capture requires WORKSPACE_ROOT");

const db = new PrismaClient();
const shutdown = new AbortController();
try {
  const assembly = await prepareDockerRetainedExecAssembly({ workspaceRoot, db });
  if (!assembly) throw new Error("Docker capture requires a local Engine and private workspace root");
  const server = await assembly.listenForCapture(shutdown.signal);
  const stop = () => {
    shutdown.abort();
    server.close();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await once(server, "close");
} finally {
  await db.$disconnect();
}
