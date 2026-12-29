import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProjectToolPullCredential } from "./project-tools.ts";

const hub = "https://index.docker.io/v1/";

/** Only the pull side reads the platform-managed, project-authorized credential. */
export async function projectToolPullAuth(image: string, credential?: ProjectToolPullCredential):
  Promise<{ registry: string; auth?: string }> {
  if (!/^[a-z0-9][a-zA-Z0-9_./:@-]*$/.test(image)) throw new Error("Invalid project tool image");
  const first = image.split("/", 1)[0]!;
  const registry = image.includes("/") && (first === "localhost" || /[.:]/.test(first)) ? first : "docker.io";
  if (!credential) return { registry };
  const dir = credential.dockerConfigDir;
  if (dir && isAbsolute(dir)) {
    try {
      const { auths } = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
      const auth = (auths[registry] ?? (registry === "docker.io" ? auths[hub] : undefined))?.auth;
      if (typeof auth === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(auth) &&
          /^[^:\0\r\n]+:[^\0\r\n]+$/.test(Buffer.from(auth, "base64").toString("utf8"))) return { registry, auth };
    } catch {
      // Do not expose the credential path or a JSON parser's input excerpt.
    }
  }
  throw new Error("Project tool registry credential unavailable");
}

export async function withProjectToolPullConfig<T>(image: string, credential: ProjectToolPullCredential | undefined,
  operation: (dir: string) => Promise<T>): Promise<T> {
  const { registry, auth } = await projectToolPullAuth(image, credential);
  const dir = await mkdtemp(join(tmpdir(), "project-tool-pull-"));
  try {
    // An empty auth entry also disables Docker's default credential helper for anonymous pulls.
    const auths = { [registry === "docker.io" ? hub : registry]: { auth } };
    await writeFile(join(dir, "config.json"), JSON.stringify({ auths }), { mode: 0o600 });
    return await operation(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
