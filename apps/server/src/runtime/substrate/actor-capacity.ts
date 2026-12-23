import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  DEFAULT_SUBSTRATE_ACTOR_RESOURCES,
  type SubstrateActorResources,
} from "./review-template.ts";

export const SUBSTRATE_CAPACITY_MAX_CPU_MILLICORES = 999_999;
export const SUBSTRATE_CAPACITY_MIN_MEMORY_BYTES = 256 * 1024 * 1024;
export const SUBSTRATE_CAPACITY_MAX_MEMORY_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TiB

export const substrateActorCapacityOverrideSchema = z.object({
  cpuMillicores: z.number().int().positive().max(SUBSTRATE_CAPACITY_MAX_CPU_MILLICORES).nullable().optional(),
  memoryBytes: z.number().int().min(SUBSTRATE_CAPACITY_MIN_MEMORY_BYTES).max(SUBSTRATE_CAPACITY_MAX_MEMORY_BYTES).nullable().optional(),
}).strict();

export type SubstrateActorCapacityOverride = z.infer<typeof substrateActorCapacityOverrideSchema>;

export function parseSubstrateActorCapacityOverride(raw: unknown): SubstrateActorCapacityOverride | undefined {
  if (raw === null || raw === undefined) return undefined;
  const parsed = substrateActorCapacityOverrideSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  if (parsed.data.cpuMillicores === undefined && parsed.data.memoryBytes === undefined) return undefined;
  return parsed.data;
}

export function resolveSubstrateActorResources(
  base: SubstrateActorResources | undefined,
  override?: SubstrateActorCapacityOverride,
): { cpuMillicores: number | null; memoryBytes: number | null } {
  const cpuMillicores = override && override.cpuMillicores !== undefined
    ? override.cpuMillicores
    : (base?.cpuMillicores !== undefined ? base.cpuMillicores : DEFAULT_SUBSTRATE_ACTOR_RESOURCES.cpuMillicores);
  const memoryBytes = override && override.memoryBytes !== undefined
    ? override.memoryBytes
    : (base?.memoryBytes !== undefined ? base.memoryBytes : DEFAULT_SUBSTRATE_ACTOR_RESOURCES.memoryBytes);
  return { cpuMillicores, memoryBytes };
}

export async function readSystemSubstrateCapacity(
  db: Pick<PrismaClient, "systemSetting">,
): Promise<SubstrateActorCapacityOverride | undefined> {
  const row = await db.systemSetting.findUnique({
    where: { id: "system" },
    select: { substrateActorResources: true },
  });
  return parseSubstrateActorCapacityOverride(row?.substrateActorResources);
}

export async function writeSystemSubstrateCapacity(
  db: Pick<PrismaClient, "systemSetting">,
  override: SubstrateActorCapacityOverride | null,
  updatedByUserId?: number,
): Promise<SubstrateActorCapacityOverride | undefined> {
  const value = override === null ? Prisma.JsonNull : (override as Prisma.InputJsonValue);
  await db.systemSetting.upsert({
    where: { id: "system" },
    create: {
      id: "system",
      substrateActorResources: value,
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
    },
    update: {
      substrateActorResources: value,
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
    },
  });
  return override ?? undefined;
}
