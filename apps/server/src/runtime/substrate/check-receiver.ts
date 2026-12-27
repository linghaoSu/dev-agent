import { readdir, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Prisma, type PrismaClient } from "@prisma/client";
import { SubstrateControlClient, type SubstrateActorTemplate } from "@ci-agent/runner/src/substrate/control.ts";
import { loadConfig } from "../../config.ts";
import { createTaskPersistence } from "../../store-factory.ts";
import { taskExecutionEvidence } from "../../task-execution-evidence.ts";
import { checkControlAccess, checkReviewEgress } from "./check-egress.ts";
import { readSubstrateDeploymentConfig, readSubstrateSessionRouter, type SubstrateReviewOptions } from "./review-config.ts";
import { buildReviewActorTemplate } from "./review-template.ts";

type Settings = Awaited<ReturnType<typeof readSubstrateDeploymentConfig>>;
type Control = Pick<SubstrateControlClient, "getActor" | "getActorTemplate" | "close">;
export interface ReceiverSample {
  backend: "docker" | "substrate" | "mixed" | "unknown";
  templateSpace?: string;
  templateName?: string;
}

// An observed execution receipt is stronger evidence than the planned route or a container ID.
// Read only the latest ordinary initial review of each exact configured project.
export async function receiverSamples(db: Pick<PrismaClient, "$transaction">, routes: Pick<SubstrateReviewOptions, "project">[]) {
  const samples = new Map<number, ReceiverSample>();
  if (!routes.length) return samples;
  const projects = routes.map(({ project }) => Prisma.sql`(${project.id}::int, ${project.pathWithNamespace}::text)`);
  const rows = await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return tx.$queryRaw<Array<{
      projectId: number; taskId: string; id: string; result: string; detail: string | null; createdAt: Date;
      templateSpace: string | null; templateName: string | null;
    }>>`
      SELECT p.id AS "projectId", t.id AS "taskId", e.id, e.result, e.detail, e."createdAt",
        r."templateSpace", r."templateName"
      FROM (VALUES ${Prisma.join(projects)}) AS p(id, path)
      JOIN LATERAL (
        SELECT id, "substrateReviewRunId" FROM "Task"
        WHERE "projectId" = p.id AND "projectPath" = p.path AND agent = 'codex'
          AND NOT "privateReviewQuestion" AND trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW')
          AND "startedAt" IS NOT NULL
        ORDER BY "startedAt" DESC, id DESC LIMIT 1
      ) t ON true
      JOIN "AuditEvent" e ON e."taskId" = t.id AND e."projectId" = p.id
        AND e.source = 'system' AND e.action = 'execution_receipt'
      LEFT JOIN "SubstrateActorRun" r ON r."runId" = t."substrateReviewRunId"
        AND r."taskId" = t.id AND r."sessionId" IS NULL`;
  });
  for (const { project } of routes) {
    const records = rows.filter(row => row.projectId === project.id);
    const first = records[0];
    if (!first) continue;
    const { backend } = taskExecutionEvidence({ id: first.taskId, project }, records.map(row => ({
      id: row.id, taskId: row.taskId, projectId: row.projectId, createdAt: row.createdAt.toISOString(),
      action: "execution_receipt", source: "system", result: row.result, detail: row.detail ?? undefined,
    })));
    samples.set(project.id, { backend, templateName: first.templateName ?? undefined, templateSpace: first.templateSpace ?? undefined });
  }
  return samples;
}

async function compareSamples(routes: SubstrateReviewOptions[], atespace: string, control: Control | undefined,
  samples: Map<number, ReceiverSample>, lines: string[]) {
  const templates = new Map<string, Promise<SubstrateActorTemplate | undefined>>();
  for (const route of routes) {
    const label = `[project maintainer] project=${route.project.id} latest initial review`;
    const sample = samples.get(route.project.id);
    if (!sample || sample.backend === "unknown" || sample.backend === "mixed") {
      lines.push(`UNTESTED ${label} has no unambiguous execution receipt.`);
      continue;
    }
    const expected = route.initialReviewBackend ?? "substrate";
    lines.push(`${sample.backend === expected ? "MATCH" : "CHANGE"} ${label} ran on ${sample.backend}, configured=${expected}.`);
    if (sample.backend !== "substrate") continue;
    const name = sample.templateName;
    let actual: SubstrateActorTemplate | undefined;
    if (control && sample.templateSpace === atespace && name && /^ci-review-[a-f0-9]{40}$/.test(name)) {
      if (!templates.has(name)) templates.set(name, control.getActorTemplate({ atespace, name }).catch(() => undefined));
      actual = await templates.get(name);
    }
    if (!actual || actual.metadata.deleteTime || actual.metadata.name !== name || actual.metadata.atespace !== atespace) {
      lines.push(`UNTESTED [cluster operator] project=${route.project.id} historical template is unavailable or access is restricted.`);
      continue;
    }
    const { containers } = actual;
    const container = (role: string) => containers.find(item => item.name === role);
    const browser = container("playwright");
    const changed = [
      container("coding-agent")?.image !== (browser ? route.playwright?.codexImage : route.images.codex) && "coding-agent",
      container("gitlab-checkout")?.image !== (route.skillCheckoutImage ?? route.images.checkout) && "checkout",
      container("management")?.image !== route.images.manager && "manager",
      browser && browser.image !== route.playwright?.image && "browser",
      ["gitlab-checkout", "management"].some(role => container(role)?.env?.find(item =>
        item.name === "CI_AGENT_REVIEW_ORIGIN")?.value !== URL.parse(route.reviewOrigin)?.origin) && "callback",
    ].filter(Boolean);
    lines.push(`${changed.length ? "CHANGE" : "MATCH"} [cluster operator] project=${route.project.id} historical template: ${changed.join(", ") || "images and callback"}.`);
  }
}

async function checkPins(settings: Settings, routes: SubstrateReviewOptions[]) {
  const { dependencyScan, viewDiff, viewHover, session } = settings;
  for (const route of routes) {
    const input = { ...route, atespace: settings.cleanup.atespace, playwright: undefined };
    buildReviewActorTemplate(input);
    if (route.playwright) buildReviewActorTemplate({ ...input, playwright: route.playwright,
      images: { ...route.images, codex: route.playwright.codexImage } });
  }
  // The other optional image fields are already pinned by the deployment schema.
  const pins = [dependencyScan?.image, dependencyScan?.index?.image, viewDiff?.image, viewHover?.image,
    viewHover?.mixed?.goImage, viewHover?.mixed?.vueImage, ...routes.flatMap(route => [route.indexImage, route.claude?.image])];
  if (pins.some(pin => pin !== undefined && !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(pin))) throw new Error();
  if (session) await readSubstrateSessionRouter(session);
}

export async function receiverReport(env: NodeJS.ProcessEnv, readSamples: (routes: SubstrateReviewOptions[]) => Promise<Map<number, ReceiverSample>>,
  connect: (settings: Settings) => Control = ({ cleanup: { atespace: _, ...connection } }) =>
    new SubstrateControlClient({ ...connection, rpcTimeoutMs: 5_000 })) {
  const config = loadConfig(env);
  const settings = config.substrateActorCleanupConfigFile ? await readSubstrateDeploymentConfig(config.substrateActorCleanupConfigFile) : undefined;
  const lines = ["[deployment operator] Offline route and network configuration"];
  let blocked = false;
  const egress = async (check: "routes" | "targets" | "issuer" | "callback") => {
    try { lines.push(await checkReviewEgress(env, check, { config, settings })); }
    catch (error) {
      // checkReviewEgress exposes a fixed check stage, never a response body or credential URI.
      lines.push(`BLOCKED [network operator] ${(error as Error).message}`);
      blocked = true;
    }
  };
  await egress("routes");
  await egress("targets");
  lines.push("UNTESTED [network operator] Model traffic, browser access and signed callbacks from their own networks.");
  if (!settings) return { lines, blocked };
  lines.push("[cluster operator] Native image configuration, Server probes and historical comparisons");
  const routes: SubstrateReviewOptions[] = settings.review ? [settings.review, ...(settings.additionalReviews ?? [])] : [];
  try {
    await checkPins(settings, routes);
    lines.push("CHECKED [cluster operator] Configured native image pins. UNTESTED worker caches and live Session TLS.");
  } catch {
    lines.push("BLOCKED [cluster operator] Check native image roles, review templates and Session TLS files.");
    blocked = true;
  }
  let control: Control | undefined;
  try {
    try {
      control = connect(settings);
      lines.push(await checkControlAccess(control, settings.cleanup.atespace));
    } catch {
      lines.push("BLOCKED [cluster operator] Verify Control DNS, TLS trust and certificate names, Atespace and GetActor permission. UNTESTED historical templates.");
      blocked = true;
      control?.close();
      control = undefined;
    }
    if (routes.length) {
      await egress("issuer");
      await egress("callback");
      const samples = await readSamples(routes).catch(() => {
        lines.push("UNTESTED [database operator] Review execution receipts could not be read.");
        return new Map<number, ReceiverSample>();
      });
      await compareSamples(routes, settings.cleanup.atespace, control, samples, lines);
    }
  } finally { control?.close(); }
  return { lines, blocked };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { prisma } = await createTaskPersistence({ databaseUrl: process.env.DATABASE_URL });
    try {
      const report = await receiverReport(process.env, routes => receiverSamples(prisma, routes));
      console.log(report.lines.join("\n"));
      if (report.blocked) process.exitCode = 1;
      const directory = new URL("../../../prisma/migrations/", import.meta.url);
      const files = await readdir(directory, { withFileTypes: true });
      const bundled = new Set(files.filter(file => file.isDirectory()).map(file => file.name));
      for (const name of bundled) {
        const sql = await stat(new URL(name + "/migration.sql", directory));
        if (!sql.isFile() || !sql.size) throw new Error();
      }
      const applied = await prisma.$queryRaw<{ migration_name: string }[]>`
        SELECT DISTINCT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
      if (!bundled.size || applied.some(row => !bundled.has(row.migration_name))) throw new Error();
      console.log(`CHECKED [database operator] ${bundled.size - applied.length} bundled migrations still to apply. No migrations executed.`);
    } finally { await prisma.$disconnect(); }
  } catch {
    console.log("BLOCKED [deployment operator] Check the receiver settings, database access and bundled migration history.");
    process.exitCode = 1;
  }
}
