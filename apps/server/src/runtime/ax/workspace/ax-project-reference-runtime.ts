import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isNonZeroAxUuid, validateAxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { AX_REFERENCE_PREPARER_PORT, withAxPreparerGuest, type AxPreparerRouterOptions } from "@ci-agent/runner/src/ax/preparer-guest.ts";
import type { AppConfig } from "../../../config.ts";
import type { WithAxProjectPreparerGuest } from "../execution/checkpoint.ts";
import type { AxProjectReferencePlan } from "./ax-project-reference-seed.ts";
import { AX_WORKSPACE_ROOT } from "./ax-workspace.ts";

const REFERENCE_RUNTIME_PATHS = ["/run/dev-agent/ax-project-reference.json", "/run/secrets/ax/ax-project-reference.json"];
type AxPlacement = Pick<NonNullable<AppConfig["ax"]>, "atespace" | "image">;

interface ProjectReferenceRuntimeFile {
  template?: { name?: string; uid?: string };
  lockPath?: string;
  router?: Partial<AxPreparerRouterOptions>;
}

const absolutePath = (path: unknown): path is string => typeof path === "string" && isAbsolute(path);

/** Read the operator-mounted binding once, without admitting an unconfigured target. */
export async function loadAxProjectReferenceRuntime(ax: AxPlacement, file?: string): Promise<{
  resolveProjectReference: () => Promise<AxProjectReferencePlan>;
  withProjectPreparerGuest: WithAxProjectPreparerGuest;
} | undefined> {
  let contents: string | undefined;
  for (const bindingPath of file === undefined ? REFERENCE_RUNTIME_PATHS : [file]) {
    try {
      contents = await readFile(bindingPath, "utf8");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (contents === undefined) return undefined;
  const runtime = JSON.parse(contents) as ProjectReferenceRuntimeFile | null;
  const { template, lockPath, router } = runtime ?? {};
  if (typeof template?.name !== "string" || !isNonZeroAxUuid(template.uid) ||
      typeof lockPath !== "string" || !/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(lockPath) ||
      lockPath.split("/").some(part => [".", "..", ".git"].includes(part)) ||
      typeof router?.address !== "string" || !router.address ||
      !absolutePath(router.caFile) || !absolutePath(router.certFile) || !absolutePath(router.keyFile) ||
      (router.authority !== undefined && typeof router.authority !== "string") ||
      !/@sha256:[a-f0-9]{64}$/.test(ax.image)) {
    throw new Error("Invalid AX project reference runtime binding");
  }
  const templateRef = { name: template.name, atespace: ax.atespace, uid: template.uid };
  validateAxTaskRef(templateRef);
  const tls = { address: router.address, authority: router.authority, caFile: router.caFile,
    certFile: router.certFile, keyFile: router.keyFile };
  const plan: AxProjectReferencePlan = {
    template: templateRef, image: ax.image, lockPath, reader: "reader", preparer: "preparer",
    reference: { name: "reference", path: "/mnt/ate-reference" },
    output: { name: "output", path: AX_WORKSPACE_ROOT },
    preparerLaunch: { command: ["/usr/local/bin/ax-task-runner"], args: ["--port", String(AX_REFERENCE_PREPARER_PORT)] },
  };
  return {
    resolveProjectReference: async () => plan,
    withProjectPreparerGuest: (actor, run) => withAxPreparerGuest(tls, actor, run),
  };
}
