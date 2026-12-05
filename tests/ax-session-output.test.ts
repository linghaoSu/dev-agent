import { describe, expect, it } from "vitest";
import { createAxSessionOutput } from "../apps/server/src/runtime/ax/session/output.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import type { AxExecution } from "../packages/runner/src/ax/execution.ts";

function fixture() {
  let auth = JSON.stringify({ tokens: { access_token: "original-private-session-token" } });
  let failure = false;
  const guest = { readFile: async function* () {
    if (failure) throw new Error("synthetic credential transport failure");
    yield Buffer.from(auth);
  } } as unknown as AxGuestClient;
  const output = createAxSessionOutput({ guest, agent: "codex", secrets: ["private-gitlab-oauth-token"],
    execution: { directory: "/workspace/execution", task: { name: "session", atespace: "test" } } as AxExecution });
  return { output, rotate: (token: string) => { auth = JSON.stringify({ tokens: { access_token: token } }); },
    invalid: () => { auth = "invalid-original-private-session-token"; }, fail: () => { failure = true; }, resume: () => { failure = false; } };
}

describe("AX Session streaming credential redaction", () => {
  it("publishes a terminal prompt immediately and hides refreshed tokens across every frame boundary", async () => {
    const token = "rotated-private-session-access-token";
    for (let split = 1; split < token.length; split++) {
      const f = fixture();
      const prompt = await f.output.preview("stdout", Buffer.from("Select provider: "));
      expect(prompt.data.toString()).toBe("Select provider: "); prompt.commit();
      f.rotate(token);
      const first = await f.output.preview("stdout", Buffer.from(token.slice(0, split)));
      expect(first.data.length).toBe(0); expect(first.heldBytes).toBe(split); first.commit();
      const second = await f.output.preview("stdout", Buffer.from(token.slice(split) + "\n"));
      expect(second.data.toString()).toBe("[REDACTED]\n"); expect(second.heldBytes).toBe(0); second.commit();
    }
  });

  it("retains older values across rotation and separates stdout/stderr prefixes", async () => {
    const f = fixture();
    const first = await f.output.preview("stdout", Buffer.from("original-private-")); first.commit();
    f.rotate("new-private-session-access-token");
    const err = await f.output.preview("stderr", Buffer.from("new-private-session-access-token")); err.commit();
    expect(err.data.toString()).toBe("[REDACTED]");
    const last = await f.output.preview("stdout", Buffer.from("session-token")); last.commit();
    expect(last.data.toString()).toBe("[REDACTED]");
  });

  it("does not consume a preview until its durable offset is saved", async () => {
    const f = fixture();
    const abandoned = await f.output.preview("stdout", Buffer.from("private-gitlab-"));
    expect(abandoned.heldBytes).toBe(15);
    const repeated = await f.output.preview("stdout", Buffer.from("private-gitlab-oauth-token"));
    expect(repeated.data.toString()).toBe("[REDACTED]"); repeated.commit();
  });

  it("fails closed on unreadable or invalid refresh without echoing credential content", async () => {
    const f = fixture(); f.fail();
    await expect(f.output.preview("stdout", Buffer.from("original-private-session-token"))).rejects.toThrow("refresh is unavailable");
    f.resume(); f.invalid();
    await expect(f.output.preview("stdout", Buffer.from("original-private-session-token"))).rejects.toThrow("refresh is invalid");
  });

  it("holds UTF-8 tails without delaying ordinary text and redacts an unfinished secret at EOF", async () => {
    const f = fixture(); const bytes = Buffer.from("你好");
    const first = await f.output.preview("stdout", bytes.subarray(0, 2)); first.commit();
    expect(first.data.length).toBe(0); expect(first.heldBytes).toBe(2);
    const second = await f.output.preview("stdout", bytes.subarray(2)); second.commit();
    expect(second.data.toString()).toBe("你好");
    const partial = await f.output.preview("stdout", Buffer.from("private-gitlab-")); partial.commit();
    const eof = await f.output.preview("stdout", Buffer.alloc(0), true);
    expect(eof.data.toString()).toBe("[REDACTED]"); expect(eof.heldBytes).toBe(0);
  });

  it("waits for the longer token when a shorter known token is its prefix", async () => {
    const f = fixture();
    const seeded = await f.output.preview("stdout", Buffer.from("prompt> ")); seeded.commit();
    f.rotate("original-private-session-token-rotated");
    const first = await f.output.preview("stdout", Buffer.from("original-private-session-token-ro")); first.commit();
    expect(first.data.length).toBe(0);
    const last = await f.output.preview("stdout", Buffer.from("tated")); last.commit();
    expect(last.data.toString()).toBe("[REDACTED]");
  });

  it("redacts URL-encoded values without leaving a token suffix behind", async () => {
    const f = fixture(); const token = "private/session+token=value"; f.rotate(token);
    const value = encodeURIComponent(token);
    const first = await f.output.preview("stdout", Buffer.from(value.slice(0, 9))); first.commit();
    const last = await f.output.preview("stdout", Buffer.from(value.slice(9))); last.commit();
    expect(Buffer.concat([first.data, last.data]).toString()).toBe("[REDACTED]");
  });
});
