import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ADDON_OPERATIONS } from "@ci-agent/shared";
import { AddonConfigError, addonCapabilities, addonCredentialIssue, parseCodingAgentAddons, type CodingAgentAddon } from "./coding-agent-addons.ts";
import { compareAddonPilot } from "./addon-pilot.ts";

// Inputs to this one-shot CLI. Only CODING_AGENT_ADDONS persists as server configuration.
const {
  ADDON_ID, ADDON_DOCKER_IMAGE, ADDON_SUBSTRATE_IMAGE, ADDON_SERVICE_ID,
  ADDON_PROJECT_ID, ADDON_PROJECT_PATH, ADDON_COMMIT,
} = process.env;

function example(login: string | undefined, substrate: boolean) {
  if (login !== "interactive" && login !== "apikey") throw new AddonConfigError("Choose interactive or apikey.");
  const agy = login === "apikey";
  const name = agy ? "agy" : "ink";
  const entries = parseCodingAgentAddons(JSON.stringify([{
    id: "addon-" + name, displayName: agy ? "AGY" : "Ink", serviceId: ADDON_SERVICE_ID ?? (agy ? "gemini" : "ink-example"),
    image: ADDON_DOCKER_IMAGE ?? `registry.example.invalid/${name}@sha256:${"a".repeat(64)}`,
    operations: ["review"], login: [login],
    ...(substrate ? { [agy ? "substrateGeminiImage" : "substrateAnthropicImage"]:
      ADDON_SUBSTRATE_IMAGE ?? `registry.example.invalid/${name}-review@sha256:${"b".repeat(64)}` } : {}),
  }]));
  if (!ADDON_DOCKER_IMAGE || (substrate && !ADDON_SUBSTRATE_IMAGE)) {
    console.error("Example contains placeholder images. Do not deploy until you supply approved, signed image digests.");
  }
  console.log(JSON.stringify(entries));
}

type Pilot = NonNullable<CodingAgentAddon["pilot"]>;
type Impact = {
  waiting: number;
  protected: number;
  projectBindings: number;
  pins: Array<{ backend: "docker" | "substrate"; digest: string; count: number }>;
};

function digests(images: Pick<CodingAgentAddon, "image" | "substrateGeminiImage" | "substrateAnthropicImage">) {
  return {
    docker: images.image.split("@")[1]!,
    substrate: (images.substrateGeminiImage ?? images.substrateAnthropicImage)?.split("@")[1] ?? null,
  };
}

// Only these fields cross into the offline viewer. Never serialize a registry
// entry, the build receipt, the CLI confirmation or a raw task payload.
function printPreview(entry: CodingAgentAddon, pilot?: Pilot, impact?: Impact) {
  console.log(JSON.stringify({
    schema: "dev-agent/addon-preview/v1",
    id: entry.id, login: entry.login, explicitService: Boolean(entry.serviceId),
    operations: entry.operations ?? ADDON_OPERATIONS, stable: digests(entry),
    pilot: pilot ? {
      projectId: pilot.projectId, commit: pilot.commit, candidate: digests(pilot),
      current: entry.pilot ? (entry.pilot.enabled ? "enabled" : "withdrawn") : "none",
      impact: impact ?? null,
    } : null,
  }));
}

async function pilotImpact(entry: CodingAgentAddon, pilot: Pilot) {
  if (!process.env.DATABASE_URL) return;
  const stable = digests(entry);
  const candidate = digests(pilot);
  const { createTaskPersistence } = await import("./store-factory.ts");
  const { prisma } = await createTaskPersistence({ databaseUrl: process.env.DATABASE_URL });
  try {
    const [row] = await prisma.$queryRaw<Impact[]>`
      WITH scoped AS (
        SELECT status = 'PENDING' AND "startedAt" IS NULL AS unstarted,
               "payloadJson"#>>'{addonVersion,taskId}' IS NOT DISTINCT FROM id AS pinned,
               "payloadJson"#>>'{addonVersion,backend}' AS backend, "payloadJson"#>>'{addonVersion,digest}' AS digest
        FROM "Task" WHERE "projectId" = ${pilot.projectId} AND "projectPath" = ${pilot.projectPath}
          AND "agentAddon" = ${entry.id} AND NOT "privateReviewQuestion"
          AND "trigger" IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW') AND status IN ('PENDING', 'RUNNING')
      ), versions AS (
        SELECT backend, digest, count(*)::int AS count FROM scoped WHERE pinned AND
          ((backend = 'docker' AND digest IN (${stable.docker}, ${candidate.docker})) OR
           (backend = 'substrate' AND digest IN (${stable.substrate}, ${candidate.substrate})))
        GROUP BY backend, digest
      )
      SELECT count(*) FILTER (WHERE unstarted AND NOT pinned)::int AS waiting,
             count(*) FILTER (WHERE NOT unstarted OR pinned)::int AS "protected",
             (SELECT count(*)::int FROM "CredentialBinding" b JOIN "AgentCredential" c ON c.id = b."credentialId"
              WHERE b."targetKind" = 'project' AND b."targetRef" = ${String(pilot.projectId)}
                AND COALESCE(b."runnerAgent", c.agent) = ${entry.id}) AS "projectBindings",
             COALESCE((SELECT jsonb_agg(versions ORDER BY backend, digest) FROM versions), '[]'::jsonb) AS pins
      FROM scoped
    `;
    return row;
  } finally { await prisma.$disconnect(); }
}

async function checkPilot(input: string, confirm?: string, preview = false) {
  const entries = parseCodingAgentAddons(process.env.CODING_AGENT_ADDONS, process.env.DEFAULT_AGENT?.trim());
  const entry = entries.find(item => item.id === ADDON_ID);
  if (!entry) throw new AddonConfigError("Choose one installed ADDON_ID for the pilot.");
  let evidence: unknown;
  try { evidence = JSON.parse(input); }
  catch { throw new AddonConfigError("Expected the approved build receipt on stdin."); }
  const target = {
    projectId: Number(ADDON_PROJECT_ID), projectPath: ADDON_PROJECT_PATH,
    commit: ADDON_COMMIT, image: ADDON_DOCKER_IMAGE,
    [entry.id === "addon-agy" ? "substrateGeminiImage" : "substrateAnthropicImage"]: ADDON_SUBSTRATE_IMAGE,
  };
  const pilot = compareAddonPilot(entry, target, evidence);
  if (!pilot) throw new AddonConfigError("Pilot rejected. Check the project, commit, both image pins, service ID and login methods.");
  if (entry.pilot && entry.pilot.approval !== pilot.approval) {
    throw new AddonConfigError("Withdraw the previous pilot and drain the pinned runs before replacing its images.");
  }
  const impact = await pilotImpact(entry, pilot);
  if (preview) return printPreview(entry, pilot, impact);
  const confirmation = createHash("sha256").update(JSON.stringify([pilot.approval, impact])).digest("hex");
  if (confirm !== undefined) {
    if (confirm !== confirmation) throw new AddonConfigError("The pilot preview changed. Review the current impact and confirm again.");
    // Only the reviewed block goes to stdout. Never rewrite the registry or deployment.
    console.log(JSON.stringify(pilot));
    return;
  }
  const digest = (image?: string) => image?.split("@")[1] ?? "none";
  console.log(`Project ${pilot.projectId} | ${entry.id} | login: ${entry.login.join(", ")} | commit: ${pilot.commit}`);
  console.log(`Docker: ${digest(entry.image)} -> ${digest(pilot.image)}`);
  console.log(`Substrate: ${digest(entry.substrateGeminiImage ?? entry.substrateAnthropicImage)} -> ${digest(pilot.substrateGeminiImage ?? pilot.substrateAnthropicImage)}`);
  console.log(impact ? `Waiting for first claim: ${impact.waiting} | Already claimed or pinned: ${impact.protected}`
    : "Task counts unavailable offline. Run against the server database to include the current impact.");
  console.log(impact ? `Direct project binding records: ${impact.projectBindings}` : "Binding counts unavailable offline.");
  for (const pin of impact?.pins ?? []) console.log(`Pinned ${pin.backend}: ${pin.digest} | ${pin.count}`);
  console.log("Withdraw by setting pilot.enabled=false. Keep both releases until pinned work drains.");
  console.log(`To emit the pilot block, repeat with --confirm ${confirmation}`);
}

function checkRegistry(baseline?: string, preview = false) {
  const entries = parseCodingAgentAddons(process.env.CODING_AGENT_ADDONS, process.env.DEFAULT_AGENT?.trim());
  if (baseline !== undefined) {
    if (!baseline.trim()) throw new AddonConfigError("Expected the previous registry on stdin.");
    const previous = parseCodingAgentAddons(baseline);
    for (const [index, entry] of previous.entries()) {
      for (const login of entry.login) {
        const issue = addonCredentialIssue({ codingAgentAddons: entries }, {
          agent: entry.id, addonServiceId: entry.serviceId, addonLoginMethod: login,
          method: login === "apikey" ? "apikey" : "oauth",
        });
        if (issue) throw new AddonConfigError(`Previous registry[${index}]: ${issue}. Review service identity, login methods and bindings before upgrading.`);
      }
    }
  }
  if (preview) {
    const entry = entries.find(candidate => candidate.id === ADDON_ID);
    if (!entry) throw new AddonConfigError("Choose one installed ADDON_ID for the preview.");
    return printPreview(entry);
  }
  console.log("CODING_AGENT_ADDONS valid entries: " + entries.length);
  for (const [index, entry] of entries.entries()) {
    const scope = entry.serviceId ? "explicit service ID" : "legacy ID only";
    const { docker, substrate } = addonCapabilities(entry, true);
    const backend = substrate.length ? "Docker and Substrate review" : "Docker only";
    console.log("[" + index + "] " + backend + ", " + scope);
    if (entry.pilot) console.log(`  Pilot project ${entry.pilot.projectId}: ${entry.pilot.enabled ? "enabled" : "withdrawn"} | ${entry.pilot.commit}`);
    console.log(`  Docker: ${docker.join(", ")} | Substrate (requires native route): ${substrate.join(", ") || "none"} | login: ${entry.login.join(", ")}`);
    const unsupported = (operations: readonly string[]) => ADDON_OPERATIONS.filter(op => !operations.includes(op)).join(", ") || "none";
    console.log(`  Unsupported on Docker: ${unsupported(docker)} | Substrate: ${unsupported(substrate)}`);
    if (entry.substrateGeminiSession) console.log("  AGY terminal declared for one primary project (requires native Sessions)");
  }
}

try {
  const args = process.argv.slice(2);
  if (!args.length) checkRegistry();
  else if (args.length === 1 && args[0] === "--preview-json") checkRegistry(undefined, true);
  else if (args.length === 2 && args[1] === "--preview-json" && args[0] === "--previous-stdin") {
    checkRegistry(readFileSync(0, "utf8"), true);
  } else if (args.length === 2 && args[1] === "--preview-json" && args[0] === "--pilot-stdin") {
    await checkPilot(readFileSync(0, "utf8"), undefined, true);
  } else if (args.length === 1 && args[0] === "--previous-stdin") checkRegistry(readFileSync(0, "utf8"));
  else if (args[0] === "--pilot-stdin" && (args.length === 1 || (args.length === 3 && args[1] === "--confirm"))) {
    await checkPilot(readFileSync(0, "utf8"), args[2]);
  }
  else if (args.length === 1 && args[0] === "--upstreams") {
    const { checkAddonUpstreams } = await import("./runtime/substrate/check-addon-upstreams.ts");
    console.log(await checkAddonUpstreams(process.env));
  } else if (args[0] === "--example" && (args.length === 2 || (args.length === 3 && args[2] === "--substrate"))) {
    example(args[1], args[2] === "--substrate");
  } else throw new AddonConfigError("Usage: check-coding-agent-addons.ts [--preview-json | --previous-stdin [--preview-json] | --pilot-stdin [--preview-json | --confirm HASH] | --example interactive|apikey [--substrate] | --upstreams]");
} catch (error) {
  console.error(error instanceof AddonConfigError ? error.message : "Could not validate CODING_AGENT_ADDONS");
  process.exitCode = 1;
}
