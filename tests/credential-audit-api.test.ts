import { afterEach, describe, expect, it, vi } from "vitest";

import { parseAuditQuery } from "../apps/server/src/http/credentials.ts";
import type { AgentCredentialRecord, AuditAction } from "../apps/server/src/store.ts";
import { credentialsApp, type CredentialsAppOptions } from "./helpers/credentials-api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup(options: CredentialsAppOptions = {}) {
  const app = await credentialsApp(options);
  const credential = await app.store.createCredential({
    agent: "codex",
    method: "apikey",
    label: "mine",
    ownerGitlabUserId: options.user?.id ?? 7,
    ownerUsername: options.user?.username ?? "alice",
  });
  return { ...app, credential };
}

async function seedEvent(
  app: Awaited<ReturnType<typeof setup>>,
  credential: AgentCredentialRecord,
  action: AuditAction,
  result: string,
) {
  return app.store.createAuditEvent({
    actor: { username: "alice", gitlabUserId: 7, email: "alice@example.com" },
    action,
    source: "system",
    result,
    projectId: 0,
    credentialId: credential.id,
  });
}

function read(app: Awaited<ReturnType<typeof setup>>, query = "", cookie?: string) {
  return app.app.inject({
    method: "GET",
    url: `/api/credentials/${app.credential.id}/audit${query}`,
    headers: { ...app.headers, ...(cookie ? { cookie } : {}) },
  });
}

describe("GET /api/credentials/:id/audit", () => {
  it("returns the owner's credential trail newest first", async () => {
    const app = await setup();
    try {
      const used = await seedEvent(app, app.credential, "credential_used", JSON.stringify({ origin: "container_label" }));
      const denied = await seedEvent(app, app.credential, "credential_denied", JSON.stringify({ reason: "no_binding" }));
      // Both rows are created within one millisecond, so the newest-first
      // assertion needs real timestamps rather than the uuid tiebreak.
      await pinCreatedAt(app, [used.id], "2026-01-01T00:00:00.000Z");
      await pinCreatedAt(app, [denied.id], "2026-01-02T00:00:00.000Z");
      // Another credential's row must not leak into this page.
      const other = await app.store.createCredential({
        agent: "codex", method: "apikey", label: "other", ownerGitlabUserId: 7, ownerUsername: "alice",
      });
      await seedEvent(app, other, "credential_used", "{}");

      const response = await read(app, "?from=2020-01-01T00:00:00.000Z");
      expect(response.statusCode).toBe(200);
      const body = response.json() as { events: Array<{ action: string; credentialId?: string }> };
      expect(body.events.map((event) => event.action)).toEqual(["credential_denied", "credential_used"]);
      expect(new Set(body.events.map((event) => event.credentialId))).toEqual(new Set([app.credential.id]));
    } finally {
      await app.cleanup();
    }
  });

  it("answers a non-owner with the same 404 as a credential that does not exist", async () => {
    const app = await setup();
    try {
      const bob = await app.signInAs({ id: 9, username: "bob" });
      const foreign = await read(app, "", bob);
      const missing = await app.app.inject({
        method: "GET",
        url: "/api/credentials/does-not-exist/audit",
        headers: { ...app.headers, cookie: bob },
      });

      expect(foreign.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(foreign.body).toBe(missing.body);
    } finally {
      await app.cleanup();
    }
  });

  it("lets a manager read another user's trail", async () => {
    const app = await setup({ managers: ["carol"] });
    try {
      await seedEvent(app, app.credential, "credential_denied", JSON.stringify({ reason: "owner_inactive" }));
      const carol = await app.signInAs({ id: 11, username: "carol" });

      const response = await read(app, "", carol);
      expect(response.statusCode).toBe(200);
      expect((response.json() as { events: unknown[] }).events).toHaveLength(1);
    } finally {
      await app.cleanup();
    }
  });

  /**
   * The neighbouring /api/admin/credentials defines "manager" as write scope
   * plus the allowlist; a second, looser definition in the same file is how the
   * loose one spreads. A read-scope manager therefore looks like a stranger.
   */
  it("refuses a listed manager holding only a read scope", async () => {
    const app = await setup({ managers: ["carol"], scope: "api" });
    try {
      const carol = await app.signInAs({ id: 11, username: "carol" });
      expect((await read(app, "", carol)).statusCode).toBe(404);
    } finally {
      await app.cleanup();
    }
  });

  it("answers 503 oauth_required on a deployment without OAuth", async () => {
    const app = await setup({ oauth: false });
    try {
      const response = await read(app);
      expect(response.statusCode).toBe(503);
      expect((response.json() as { code: string }).code).toBe("oauth_required");
    } finally {
      await app.cleanup();
    }
  });

  it("strips the actor email from every returned event", async () => {
    const app = await setup();
    try {
      await seedEvent(app, app.credential, "credential_used", "{}");
      const response = await read(app);
      expect(response.body).not.toContain("alice@example.com");
      expect(response.body).not.toContain('"email"');
      const body = response.json() as { events: Array<{ actor?: { username?: string } }> };
      expect(body.events[0]?.actor?.username).toBe("alice");
    } finally {
      await app.cleanup();
    }
  });

  it("clamps an oversized limit and falls back on an unusable one", () => {
    expect(parseAuditQuery({ limit: "5000" }).limit).toBe(1000);
    expect(parseAuditQuery({ limit: "0" }).limit).toBe(100);
    expect(parseAuditQuery({ limit: "abc" }).limit).toBe(100);
    expect(parseAuditQuery({}).limit).toBe(100);
    expect(parseAuditQuery({ limit: "25" }).limit).toBe(25);
  });

  it("rejects a half cursor", async () => {
    const app = await setup();
    try {
      const response = await read(app, "?before=2026-01-01T00:00:00.000Z");
      expect(response.statusCode).toBe(400);
      expect((response.json() as { code: string }).code).toBe("invalid_cursor");
    } finally {
      await app.cleanup();
    }
  });

  it("rejects an unknown action and accepts both the single and repeated form", async () => {
    const app = await setup();
    try {
      await seedEvent(app, app.credential, "credential_used", "{}");
      await seedEvent(app, app.credential, "credential_denied", "{}");

      const bad = await read(app, "?action=not_an_action");
      expect(bad.statusCode).toBe(400);
      expect((bad.json() as { code: string }).code).toBe("invalid_action");

      const single = await read(app, "?action=credential_used");
      expect((single.json() as { events: unknown[] }).events).toHaveLength(1);

      const repeated = await read(app, "?action=credential_used&action=credential_denied");
      expect((repeated.json() as { events: unknown[] }).events).toHaveLength(2);
    } finally {
      await app.cleanup();
    }
  });

  it("defaults to a 30-day window that an explicit from can widen", async () => {
    const app = await setup();
    try {
      const old = await seedEvent(app, app.credential, "credential_used", "{}");
      await pinCreatedAt(app, [old.id], new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString());

      const windowed = await read(app);
      expect((windowed.json() as { events: unknown[] }).events).toHaveLength(0);
      expect((windowed.json() as { window: { from: string } }).window.from).toBeTruthy();

      const widened = await read(app, "?from=2000-01-01T00:00:00.000Z");
      expect((widened.json() as { events: unknown[] }).events).toHaveLength(1);
    } finally {
      await app.cleanup();
    }
  });

  it("pages to the end with nextCursor and only offers one on a full page", async () => {
    const app = await setup();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        ids.push((await seedEvent(app, app.credential, "credential_used", "{}")).id);
      }

      const seen: string[] = [];
      let query = "?limit=2";
      for (let page = 0; page < 5; page += 1) {
        const body = (await read(app, query)).json() as {
          events: Array<{ id: string }>;
          nextCursor?: { before: string; beforeId: string };
          window: { from: string };
        };
        seen.push(...body.events.map((event) => event.id));
        if (!body.nextCursor) break;
        query = `?limit=2&from=${encodeURIComponent(body.window.from)}`
          + `&before=${encodeURIComponent(body.nextCursor.before)}&beforeId=${body.nextCursor.beforeId}`;
      }

      expect(new Set(seen)).toEqual(new Set(ids));
      expect(seen).toHaveLength(ids.length);
    } finally {
      await app.cleanup();
    }
  });

  /**
   * The default window is relative to `now`, so a scroll that outlives it would
   * exclude a row by the cursor on one page and by a later `from` on the next —
   * losing it entirely. Replaying the first page's window is what prevents that.
   */
  it("loses no rows when the clock crosses the default window between pages", async () => {
    const app = await setup();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        ids.push((await seedEvent(app, app.credential, "credential_used", "{}")).id);
      }
      // Two rows sit just inside the window at first-page time and would fall
      // outside a window recomputed on the second request.
      const now = Date.now();
      await pinCreatedAt(app, ids.slice(0, 2), new Date(now - 29 * 24 * 60 * 60_000).toISOString());

      const first = (await read(app, "?limit=2")).json() as {
        events: Array<{ id: string }>;
        nextCursor: { before: string; beforeId: string };
        window: { from: string };
      };

      vi.useFakeTimers();
      vi.setSystemTime(now + 3 * 24 * 60 * 60_000);
      const second = (await read(
        app,
        `?limit=2&from=${encodeURIComponent(first.window.from)}`
          + `&before=${encodeURIComponent(first.nextCursor.before)}&beforeId=${first.nextCursor.beforeId}`,
      )).json() as { events: Array<{ id: string }> };
      vi.useRealTimers();

      const seen = [...first.events, ...second.events].map((event) => event.id);
      expect(new Set(seen)).toEqual(new Set(ids));
      expect(seen).toHaveLength(ids.length);
    } finally {
      await app.cleanup();
    }
  });

  it("applies no default window to a cursored request that omits from", () => {
    expect(parseAuditQuery({ before: "2026-01-01T00:00:00.000Z", beforeId: "a" }).from).toBeUndefined();
    expect(parseAuditQuery({}).from).toBeTruthy();
  });

  /**
   * The in-memory store compares these as strings and Prisma as instants, so an
   * offset-bearing input would otherwise select different rows per deployment.
   */
  it("canonicalises from/to/before before they reach the store", () => {
    const parsed = parseAuditQuery({
      from: "2026-01-01T08:00:00+08:00",
      to: "2026-01-02T00:00:00Z",
      before: "2026-01-03T00:00:00+02:00",
      beforeId: "a",
    });
    expect(parsed.from).toBe("2026-01-01T00:00:00.000Z");
    expect(parsed.to).toBe("2026-01-02T00:00:00.000Z");
    expect(parsed.before?.createdAt).toBe("2026-01-02T22:00:00.000Z");
  });
});

/** The store stamps `createdAt` itself; the window cases need to choose it. */
async function pinCreatedAt(
  app: Awaited<ReturnType<typeof setup>>,
  ids: readonly string[],
  iso: string,
): Promise<void> {
  const events = (app.store as unknown as { auditEvents: Map<string, { createdAt: string }> }).auditEvents;
  for (const id of ids) {
    const event = events.get(id);
    if (event) events.set(id, { ...event, createdAt: iso });
  }
}
