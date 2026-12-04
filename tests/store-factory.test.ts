import { describe, expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import {
  createPrismaTaskStore,
  createTaskStore,
  type PrismaClientConstructor,
} from "../apps/server/src/store-factory.ts";

// Moved from tests/prisma-store.test.ts when the fake Prisma client was removed (consolidation plan 1.4, F5).
describe("createTaskStore", () => {
  it("always builds the database store and refuses to start without DATABASE_URL", async () => {
    // The in-memory store is a test double only; the server has no memory mode.
    await expect(createTaskStore(loadConfig({}))).rejects.toThrow("DATABASE_URL is required");
    await expect(createTaskStore(loadConfig({ TASK_STORE: "prisma" }))).rejects.toThrow("the in-memory store was removed");

    const constructorOptions: unknown[] = [];
    class FakePrismaClientConstructor {
      constructor(options?: unknown) {
        constructorOptions.push(options);
      }
    }
    const databaseUrl = "configured-database-url";
    expect(createPrismaTaskStore(
      databaseUrl,
      FakePrismaClientConstructor as unknown as PrismaClientConstructor,
    )).toBeInstanceOf(PrismaTaskStore);
    expect(constructorOptions).toEqual([{ datasources: { db: { url: databaseUrl } } }]);
  });
});
