import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { foregroundFixture } from "./helpers/session-turn-foreground.ts";

async function fixture() {
  const f = await foregroundFixture();
  const turn = { threadId: randomUUID(), turnId: randomUUID(), preview: { text: "secret", answer: "reply" } };
  let reads = 0;
  const channel = {
    supportsTurns: true,
    afterRead: () => {},
    async readLatestCompletedTurn(signal: AbortSignal, expected?: string) {
      if (!await f.window.authorize(signal) || expected && expected !== turn.turnId) return;
      reads++;
      this.afterRead();
      return turn;
    },
  };
  return { ...f, channel, reads: () => reads };
}

describe("native v2 foreground turn owner", () => {
  it("requires the exact registered process, opening and GitLab owner and a capable boot", async () => {
    const f = await fixture();
    expect(f.attach()).toBeUndefined();
    f.channel.supportsTurns = false;
    f.register(f.channel);
    f.channel.supportsTurns = true;
    expect(f.attach()).toBeUndefined();
    f.register(f.channel);
    expect(f.foreground.attach({ ...f.input, process: (await fixture()).input.process })).toBeUndefined();
    expect(f.foreground.attach({ ...f.input, gitlabUserId: 10 })).toBeUndefined();
    expect(f.foreground.attach({ ...f.input, opening: { ...f.input.opening, id: randomUUID() } })).toBeUndefined();
    expect(await f.window.authorize(f.controller.signal)).toBe(false);
    const selection = f.attach()!;
    const preview = await selection.select();
    expect(preview?.preview).toEqual({ text: "***", answer: "reply" });
    expect(await f.window.authorize(f.controller.signal)).toBe(false);
    f.live.revision++;
    expect(await selection.confirm(preview!.turnId)).toBeUndefined();
    expect(f.reads()).toBe(1);
  });

  it("does not lend an in-flight permission to another socket on the same process", async () => {
    const f = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    f.register({ supportsTurns: true, async readLatestCompletedTurn(signal, expected) {
      started();
      await held;
      return f.channel.readLatestCompletedTurn(signal, expected);
    } });
    const first = f.attach()!.select();
    await pending;
    try { expect(await f.attach()!.select()).toBeUndefined(); }
    finally { release(); }
    expect(await first).toBeDefined();
    expect(f.reads()).toBe(1);
  });

  it.each(["claim", "replaced", "detached", "channel", "owner", "revision"])(
    "discards the projection on loss of %s during the read", async cause => {
      const f = await fixture();
      f.register(f.channel);
      const selection = f.attach()!;
      f.channel.afterRead = () => {
        if (cause === "claim") f.live.claim = false;
        if (cause === "owner") f.live.owner = false;
        if (cause === "channel") f.channel.supportsTurns = false;
        if (cause === "replaced") f.register(f.channel);
        if (cause === "detached") f.foreground.remove(f.input.process);
        if (cause === "revision") f.live.revision++;
      };
      expect(await selection.select()).toBeUndefined();
      expect(f.reads()).toBe(1);
      expect(await f.window.authorize(f.controller.signal)).toBe(false);
    });

  it("stops before re-reading when the reported review changed or the attachment ended", async () => {
    const f = await fixture();
    f.register(f.channel);
    const selection = f.attach()!;
    const preview = await selection.select();
    await f.store.updateTask(f.input.task.id, { reportableHeadSha: "b".repeat(40) });
    expect(await selection.confirm(preview!.turnId)).toBeUndefined();
    expect(await selection.select()).toBeUndefined();
    f.controller.abort();
    expect(f.attach()).toBeUndefined();
    expect(f.reads()).toBe(1);
  });
});
