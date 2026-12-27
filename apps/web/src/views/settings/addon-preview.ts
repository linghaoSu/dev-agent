import { ADDON_OPERATIONS, isCodingAgentAddon, type CodingAgentAddonId } from "@ci-agent/shared";
import { z } from "zod";

// The viewer accepts only the checker's small, redacted export. A file can be
// edited after export. Its contents cannot authorize a switch or a deployment.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const images = z.object({ docker: digest, substrate: digest.nullable() }).strict();
const count = z.number().int().nonnegative().max(2_147_483_647);
const pin = z.object({ backend: z.enum(["docker", "substrate"]), digest, count: count.positive() }).strict();
const pilot = z.object({
  projectId: count.positive(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  current: z.enum(["none", "enabled", "withdrawn"]),
  candidate: images,
  impact: z.object({
    waiting: count, protected: count, projectBindings: count, pins: z.array(pin).max(4),
  }).strict().nullable(),
}).strict();
const unique = (items: string[]) => new Set(items).size === items.length;
const exportObject = z.object({
  schema: z.literal("dev-agent/addon-preview/v1"),
  id: z.custom<CodingAgentAddonId>(isCodingAgentAddon),
  explicitService: z.boolean(),
  login: z.array(z.enum(["interactive", "apikey", "json"])).min(1).max(3).refine(unique),
  operations: z.array(z.enum(ADDON_OPERATIONS)).min(1).max(ADDON_OPERATIONS.length).refine(unique),
  stable: images,
  pilot: pilot.nullable(),
}).strict();
const preview = exportObject
  .refine(item => item.id !== "addon-agy" || (item.login.length === 1 && item.login[0] === "apikey"), { path: ["login"] })
  .refine(item => !item.pilot || (item.explicitService && item.operations.includes("review")
    && Boolean(item.stable.substrate) === Boolean(item.pilot.candidate.substrate)), { path: ["pilot"] })
  .refine(({ stable, pilot }) => {
    if (!pilot?.impact) return true;
    const { pins, protected: running } = pilot.impact;
    return pins.every(pin => pin.digest === stable[pin.backend] || pin.digest === pilot.candidate[pin.backend])
      && unique(pins.map(pin => pin.backend + pin.digest))
      && pins.reduce((sum, pin) => sum + pin.count, 0) <= running;
  }, { path: ["pilot", "impact"] });

export type AddonPreview = z.infer<typeof preview>;
export type PreviewResult = { value: AddonPreview } | { field: string };

export async function readAddonPreview(file: Pick<File, "size" | "text">): Promise<PreviewResult> {
  if (!file.size || file.size > 16 * 1024) return { field: "file" };
  try {
    const parsed = preview.safeParse(JSON.parse(await file.text()));
    if (parsed.success) return { value: parsed.data };
    // Only the schema's own field names are safe to render. Never echo input,
    // unknown keys, filenames, exception messages or the validation report.
    const [first, second] = parsed.error.issues[0].path;
    if (first === "pilot" && typeof second === "string" && Object.hasOwn(pilot.shape, second)) {
      return { field: "pilot." + second };
    }
    if (first === "stable" && (second === "docker" || second === "substrate")) return { field: "stable." + second };
    if (typeof first === "string" && Object.hasOwn(exportObject.shape, first)) return { field: first };
  } catch {
    // Unreadable files and malformed JSON use the same fixed error.
  }
  return { field: "file" };
}
