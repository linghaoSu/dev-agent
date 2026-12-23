import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error The manager image uses plain ESM.
import { actorOrigin, request, readSmall, readSmallBytes, startRunnerRun, validViewRound } from "../docker/substrate-review/actor-io.mjs";

describe("native Manager review view paths", () => {
  const round = { viewId: "view1", attempt: "group-1" };
  it("allows the bounded manifests the generator uses", () => {
    expect(validViewRound({ ...round, files: { "groups/g1/context.json": "{}", "diff-manifest.json": "{}" } })).toBe(true);
  });

  it.each(["../answer/final.txt", "groups/../context.json", "groups/g1/plan-manifest.json", "/context.json", "compare.json"])(
    "rejects any path outside the manifest set: %s", path => {
      expect(validViewRound({ ...round, files: { [path]: "{}" } })).toBe(false);
    },
  );

  it("enforces the aggregate UTF-8 byte limit", () => {
    expect(validViewRound({ ...round, files: { "context.json": "测".repeat(300 * 1024) } })).toBe(false);
  });
});

it("preserves hover handoff bytes while keeping text reads bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hover-io-"));
  try {
    const file = join(dir, "result.json");
    const raw = Buffer.from([0xff, 0x61]);
    await writeFile(file, raw);
    expect(await readSmallBytes(file, raw.length)).toEqual(raw);
    expect(await readSmall(file, raw.length)).toBe(raw.toString("utf8"));
    await expect(readSmallBytes(file, 1)).rejects.toThrow("Invalid actor handoff file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("uses the scoped tool origin and enforces its JSON byte budget", async () => {
  expect(actorOrigin("https://hover.example")).toBe("https://hover.example");
  expect(() => actorOrigin("https://hover.example/path")).toThrow("Invalid review origin");
  const signal = AbortSignal.timeout(5000);
  const input = "data:application/json,%7B%7D";
  expect(await request(input, { signal, maxJsonBytes: 2 })).toEqual({});
  await expect(request(input, { signal, maxJsonBytes: 1 })).rejects.toThrow("exceeds size limit");
});

describe("startRunnerRun glab compatibility fallback", () => {
  const signal = AbortSignal.timeout(5000);
  const glab = { host: "gitlab.example.test", apiHost: "ci.example.test", apiProtocol: "https", token: "ci-agent-glab-1234567890" };

  it("retries without glab when an older Runner rejects the unknown glab field with HTTP 400", async () => {
    const bodies: Record<string, unknown>[] = [];
    const result = await startRunnerRun("http://127.0.0.1:8091/runs/r1", {
      body: { targetSha: "a".repeat(40), prompt: "fix", implementation: true, glab },
      token: "tok",
      signal,
      browserPending: 425,
      requester: async (_url: string, options: { body: Record<string, unknown> }) => {
        bodies.push(options.body);
        if ("glab" in options.body) throw new Error("Request failed with HTTP 400");
        return 425;
      },
    });
    expect(result.status).toBe(425);
    expect(bodies).toHaveLength(2);
    expect("glab" in bodies[0]!).toBe(true);
    expect("glab" in bodies[1]!).toBe(false);
    expect("glab" in result.start.body).toBe(false);
  });

  it("does not retry on non-400 errors or when glab is absent", async () => {
    let calls = 0;
    await expect(startRunnerRun("http://127.0.0.1:8091/runs/r1", {
      body: { targetSha: "a".repeat(40), prompt: "fix", glab },
      token: "tok",
      signal,
      browserPending: 425,
      requester: async () => {
        calls++;
        throw new Error("Request failed with HTTP 409");
      },
    })).rejects.toThrow("Request failed with HTTP 409");
    expect(calls).toBe(1);

    calls = 0;
    await expect(startRunnerRun("http://127.0.0.1:8091/runs/r1", {
      body: { targetSha: "a".repeat(40), prompt: "fix" },
      token: "tok",
      signal,
      browserPending: 425,
      requester: async () => {
        calls++;
        throw new Error("Request failed with HTTP 400");
      },
    })).rejects.toThrow("Request failed with HTTP 400");
    expect(calls).toBe(1);
  });
});
