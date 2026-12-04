import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Seeds the deployment-wide `providers.json` directly. The console no longer
 * writes it (routing is decided by credential bindings), but
 * `resolveProviderForLaunch` still reads it on the launch fail-open path, so
 * tests of that path need a way to put a selection on disk.
 */
export async function seedProviderSelection(
  input: { providerAuthDir?: string },
  agent: "codex" | "claude",
  provider: "default" | "copilot",
): Promise<void> {
  const dir = input.providerAuthDir!;
  const file = path.join(dir, "providers.json");
  await mkdir(dir, { recursive: true });
  const current = await readFile(file, "utf8")
    .then((raw) => JSON.parse(raw) as Record<string, string>)
    .catch((): Record<string, string> => ({}));
  await writeFile(file, `${JSON.stringify({ codex: "default", claude: "default", ...current, [agent]: provider }, null, 2)}\n`, "utf8");
}
