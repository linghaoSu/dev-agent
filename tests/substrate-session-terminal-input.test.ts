import { describe, expect, it, vi } from "vitest";
import { createSubstrateSessionInput } from "../apps/server/src/runtime/substrate/session-terminal-input.ts";

function deferredRevision() {
  let resolve!: (value: number) => void;
  const promise = new Promise<number>(done => { resolve = done; });
  return { promise, resolve };
}

describe("owned Substrate terminal input writer", () => {
  it("serializes two attachments and delivers each input only after its durable revision", async () => {
    const first = deferredRevision();
    const acceptInput = vi.fn<() => Promise<number | undefined>>()
      .mockImplementationOnce(() => first.promise).mockResolvedValueOnce(2);
    const deliver = vi.fn(async (_data: string | Buffer, _revision: number) => undefined);
    const write = createSubstrateSessionInput({ queueLimitBytes: 64, acceptInput, deliver });
    const stdin = Buffer.from("paste");
    const earlier = write(stdin);
    stdin.fill(0);
    const next = write("submit");
    await vi.waitFor(() => expect(acceptInput).toHaveBeenCalledOnce());
    expect(deliver).not.toHaveBeenCalled();
    first.resolve(1);
    await Promise.all([earlier, next]);
    expect(deliver.mock.calls).toEqual([[Buffer.from("paste"), 1], ["submit", 2]]);
  });

  it("rejects closed ownership before dispatch and requires reattachment after an unconfirmed write", async () => {
    const acceptInput = vi.fn(async () => undefined);
    const deliver = vi.fn(async () => undefined);
    const write = createSubstrateSessionInput({ queueLimitBytes: 64, acceptInput, deliver });
    await expect(write("no lease")).rejects.toThrow("input is closed or unconfirmed");
    await expect(write("later bytes")).rejects.toThrow("input is closed or unconfirmed");
    expect(acceptInput).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("counts no-ops as no activity and bounds queued input in bytes", async () => {
    const first = deferredRevision();
    const acceptInput = vi.fn(() => first.promise);
    const deliver = vi.fn(async () => undefined);
    const write = createSubstrateSessionInput({ queueLimitBytes: 4, acceptInput, deliver });
    await write("");
    expect(acceptInput).not.toHaveBeenCalled();
    const pending = write("字");
    await expect(write("ab")).rejects.toThrow("input is closed or unconfirmed");
    first.resolve(1);
    await pending;
    expect(deliver).toHaveBeenCalledWith("字", 1);
  });
});
