import { afterEach, describe, expect, it, vi } from "vitest";

import {
  acquireAxManualCredentialReservation,
  axNativeCredentialKey,
  withAxManualCredentialWrite,
} from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";

type Row = { key: string; token: string; taskId: string; attemptId: string; executionJson: unknown };

/** Just enough of the reservation table: a unique key, and the exact-owner delete. */
function fakeDb(options: { failDelete?: boolean } = {}) {
  const rows = new Map<string, Row>();
  let tokens = 0;
  const db = {
    axCredentialReservation: {
      create: vi.fn(async ({ data }: { data: { key: string; taskId: string; attemptId: string } }) => {
        if (rows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        const row = { ...data, token: `token-${++tokens}`, executionJson: null };
        rows.set(data.key, row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { key: string; token: string; taskId: string } }) => {
        if (options.failDelete) throw new Error("database unavailable");
        const row = rows.get(where.key);
        if (!row || row.token !== where.token || row.taskId !== where.taskId || row.executionJson !== null) return { count: 0 };
        rows.delete(where.key);
        return { count: 1 };
      }),
    },
  };
  return { db: db as never, rows };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("withAxManualCredentialWrite", () => {
  const key = axNativeCredentialKey("codex", "credential-1");

  it("releases the reservation when the write throws, so the same key can be acquired again", async () => {
    const { db, rows } = fakeDb();
    const failure = new Error("value must not be empty");

    await expect(withAxManualCredentialWrite(db, key, async () => { throw failure; })).rejects.toBe(failure);

    expect(rows.has(key)).toBe(false);
    const again = await acquireAxManualCredentialReservation(db, key);
    expect(again.key).toBe(key);
  });

  it("holds the key while the write runs and releases it after success", async () => {
    const { db, rows } = fakeDb();
    const result = await withAxManualCredentialWrite(db, key, async () => {
      await expect(acquireAxManualCredentialReservation(db, key)).rejects.toMatchObject({ code: "credential_in_use" });
      return 42;
    });
    expect(result).toBe(42);
    expect(rows.has(key)).toBe(false);
  });

  it("rethrows the write's own error when the release after it also fails, and logs the release failure", async () => {
    const { db, rows } = fakeDb({ failDelete: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("disk write failed");

    await expect(withAxManualCredentialWrite(db, key, async () => { throw failure; })).rejects.toBe(failure);

    expect(logged).toHaveBeenCalledOnce();
    expect(JSON.stringify(logged.mock.calls[0])).toContain("database unavailable");
    expect(rows.has(key)).toBe(true);
  });
});
