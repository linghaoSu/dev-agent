import { describe, expect, it } from "vitest";

import type { ReviewViewResponse } from "../packages/shared/src/index.ts";
import { elapsedText, estimateText, noContentNewerId, openTriggerText, staleBanner } from "../apps/web/src/views/review/model.ts";

/** review-view-design §20.6: the page's words for an open-triggered or deferred generation. */

function response(patch: Partial<ReviewViewResponse> = {}): ReviewViewResponse {
  return {
    view: { id: "v1", status: "GENERATING" },
    currentUser: { username: "alice", name: "Alice" },
    ...patch,
  } as unknown as ReviewViewResponse;
}

describe("open trigger", () => {
  it("names the reader when their open started it, someone else otherwise", () => {
    expect(openTriggerText(response({ generationInfo: { trigger: "open", triggeredBy: { username: "alice" } } }))).toBe("由你的这次打开触发");
    expect(openTriggerText(response({ generationInfo: { trigger: "open", triggeredBy: { username: "bob", name: "李华" } } }))).toBe("李华 打开时开始生成");
    expect(openTriggerText(response({ generationInfo: { trigger: "open" } }))).toBe("有人打开链接时开始生成");
    expect(openTriggerText(response({ generationInfo: { trigger: "immediate" } }))).toBeNull();
    expect(openTriggerText(response())).toBeNull();
  });
});

describe("estimate", () => {
  const started = "2026-11-18T00:00:00.000Z";
  const at = (seconds: number) => new Date(started).getTime() + seconds * 1_000;
  const estimate = { lowSeconds: 180, highSeconds: 360, basis: "history" as const, samples: 40 };

  it("counts down from the task's start, and stops giving numbers past the upper end", () => {
    expect(estimateText(response({ generationInfo: { estimate } }), at(0))).toBe("预计 3–6 分钟");
    expect(estimateText(response({ generationInfo: { estimate, startedAt: started } }), at(60))).toBe("预计还需 2–5 分钟");
    expect(estimateText(response({ generationInfo: { estimate, startedAt: started } }), at(400))).toBe("比预计慢，仍在整理中");
    expect(estimateText(response(), at(0))).toBeNull();
  });

  it("formats the elapsed time", () => {
    expect(elapsedText(started, at(102))).toBe("已用 1:42");
    expect(elapsedText(undefined, at(1))).toBeNull();
  });
});

describe("newer head waiting for its open", () => {
  it("offers to generate and open the newest version", () => {
    expect(staleBanner(response({ view: { id: "v1", status: "READY" } as never, newer: { id: "v2", status: "DEFERRED" } })))
      .toEqual({ kind: "deferred", id: "v2" });
  });
});

describe("a version superseded before it was generated", () => {
  it("points at the newest version whatever its state; a generated one only at a ready newer view", () => {
    const old = (newer: { id: string; status: string }, viewTaskId?: string) => {
      const data = response({ view: { id: "v1", status: "SUPERSEDED", ...(viewTaskId ? { viewTaskId } : {}) } as never, newer: newer as never });
      return noContentNewerId(data, staleBanner(data));
    };
    expect(old({ id: "v2", status: "GENERATING" })).toBe("v2");
    expect(old({ id: "v2", status: "FAILED" })).toBe("v2");
    expect(old({ id: "v2", status: "DEFERRED" })).toBe("v2");
    expect(old({ id: "v2", status: "FAILED" }, "task-1")).toBeUndefined();
    expect(old({ id: "v2", status: "READY" }, "task-1")).toBe("v2");
  });
});
