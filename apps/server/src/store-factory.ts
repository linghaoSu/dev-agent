import type { Prisma, PrismaClient as GeneratedPrismaClient } from "@prisma/client";

import type { AppConfig } from "./config.ts";
import { PrismaTaskStore } from "./prisma-store.ts";
import type { TransactionRetryPolicy } from "./transaction-retry.ts";

export type PrismaClientConstructor = new (options?: Prisma.PrismaClientOptions) => GeneratedPrismaClient;

/** The server's task store: always the database. The in-memory store is a test double only. */
export async function createTaskStore(
  config: Pick<AppConfig, "databaseUrl" | "transactionRetry">,
): Promise<PrismaTaskStore> {
  return (await createTaskPersistence(config)).store;
}

export async function createTaskPersistence(config: Pick<AppConfig, "databaseUrl" | "transactionRetry">) {
  if (!config.databaseUrl) {
    throw new Error("DATABASE_URL is required: the server stores tasks in the database (the in-memory store was removed)");
  }

  const prismaClientModule = "@prisma/client";
  const { PrismaClient } = await import(prismaClientModule) as { PrismaClient: PrismaClientConstructor };
  const prisma = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
  return { prisma, store: new PrismaTaskStore(prisma, config.transactionRetry ? { transactionRetry: config.transactionRetry } : {}) };
}

export function createPrismaTaskStore(
  databaseUrl: string,
  PrismaClient: PrismaClientConstructor,
  transactionRetry?: TransactionRetryPolicy,
): PrismaTaskStore {
  return new PrismaTaskStore(
    new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
    transactionRetry ? { transactionRetry } : {},
  );
}
