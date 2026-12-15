import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { isProjectEnvironmentName, validateProjectEnvironment } from "./project-environment-policy.ts";
import { decrypt, encrypt, requireEncryptionKey } from "./token-cipher.ts";

type EnvironmentDb = Pick<PrismaClient, "projectEnvironment">;
type WriteCondition = "create" | "replace";
type EnvironmentWrite = "saved" | "invalid" | "conflict" | "changed";
type ProjectEnvironmentValues = { revision: string; values: Record<string, string> };

function ciphertextsFromJson(value: Prisma.JsonValue): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid project environment record");
  for (const [name, ciphertext] of Object.entries(value)) {
    if (!isProjectEnvironmentName(name) || typeof ciphertext !== "string") throw new Error("Invalid project environment record");
  }
  return value as Record<string, string>;
}

function associatedData(projectId: number, name: string): Buffer {
  return Buffer.from(JSON.stringify(["project-environment-v1", projectId, name]), "utf8");
}

export function createProjectEnvironment(db: EnvironmentDb, key: Buffer | undefined) {
  const table = db.projectEnvironment;
  const rowFor = (projectId: number) => table.findUnique({ where: { projectId } });

  function decryptValues(projectId: number, ciphertexts: Record<string, string>): Record<string, string> {
    const values = Object.fromEntries(Object.entries(ciphertexts).map(([name, ciphertext]) =>
      [name, decrypt(ciphertext, key, associatedData(projectId, name))]));
    if (!validateProjectEnvironment(values)) throw new Error("Invalid project environment values");
    return values;
  }

  async function modify(projectId: number, name: string, value: string | undefined,
    condition?: WriteCondition): Promise<EnvironmentWrite> {
    requireEncryptionKey(key);
    if (!isProjectEnvironmentName(name) || (value !== undefined && !validateProjectEnvironment({ [name]: value }))) return "invalid";
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await rowFor(projectId);
      const ciphertexts = row ? ciphertextsFromJson(row.ciphertexts) : {};
      const exists = Object.hasOwn(ciphertexts, name);
      if ((condition === "create" && exists) || (condition === "replace" && !exists)) return "changed";
      if (value === undefined && !exists) return "saved";
      const next = { ...ciphertexts };
      if (value === undefined) {
        delete next[name];
      } else {
        const values = { ...decryptValues(projectId, ciphertexts), [name]: value };
        if (!validateProjectEnvironment(values)) return "invalid";
        next[name] = encrypt(value, key, associatedData(projectId, name));
      }
      const revision = randomUUID();
      const written = row
        ? await table.updateMany({ where: { projectId, revision: row.revision }, data: { revision, ciphertexts: next } })
        : await table.createMany({ data: { projectId, revision, ciphertexts: next }, skipDuplicates: true });
      if (written.count === 1) return "saved";
    }
    return "conflict";
  }

  return {
    available: Boolean(key),
    async names(projectId: number): Promise<string[]> {
      requireEncryptionKey(key);
      const row = await rowFor(projectId);
      return row ? Object.keys(ciphertextsFromJson(row.ciphertexts)).sort() : [];
    },
    async revision(projectId: number): Promise<string | undefined> {
      const row = await rowFor(projectId);
      if (!row || !Object.keys(ciphertextsFromJson(row.ciphertexts)).length) return;
      requireEncryptionKey(key);
      return row.revision;
    },
    async read(projectId: number): Promise<ProjectEnvironmentValues | undefined> {
      const row = await rowFor(projectId);
      if (!row) return;
      const ciphertexts = ciphertextsFromJson(row.ciphertexts);
      if (Object.keys(ciphertexts).length === 0) return;
      return { revision: row.revision, values: decryptValues(projectId, ciphertexts) };
    },
    set(projectId: number, name: string, value: string, condition?: WriteCondition) {
      return modify(projectId, name, value, condition);
    },
    remove(projectId: number, name: string) {
      return modify(projectId, name, undefined);
    },
  };
}

export type ProjectEnvironment = ReturnType<typeof createProjectEnvironment>;
