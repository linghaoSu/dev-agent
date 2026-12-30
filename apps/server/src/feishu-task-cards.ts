import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type IORedis from "ioredis";
import type { PersonalTaskStatus } from "@ci-agent/shared";
import { personalTaskStatus, type PersonalTaskDelivery } from "./personal-task-status.ts";
import { taskRequesterGitLabUserIds, type TaskStore } from "./store.ts";

interface FeishuApp {
  publicBaseUrl: string;
  redis: Pick<IORedis, "get" | "set" | "eval">;
  /** Resolve only a verified app binding with current read access to this project. */
  verifiedOpenId(gitlabUserId: number, projectId: number): Promise<string | undefined>;
  tenantAccessToken(): Promise<string>;
  request: typeof fetch;
}

const messages = "https://open.feishu.cn/open-apis/im/v1/messages";
const labels = { queued: "排队中", running: "运行中", action_required: "需要本人操作", succeeded: "已完成",
  failed: "失败", cancelled: "已取消" };
const idFor = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 40);

function card(status: PersonalTaskStatus) {
  return JSON.stringify({
    config: { update_multi: true },
    header: { title: { tag: "plain_text", content: "任务" + labels[status.phase] } },
    elements: [
      { tag: "div", text: { tag: "plain_text", content: [status.project, status.taskId, status.status].join("\n") } },
      { tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: "查看任务" }, url: status.url }] },
    ],
  });
}

async function send(app: FeishuApp, body: object, messageId?: string) {
  const url = messageId ? messages + "/" + encodeURIComponent(messageId) : messages + "?receive_id_type=open_id";
  const token = await app.tenantAccessToken();
  const response = await app.request(url, {
    method: messageId ? "PATCH" : "POST", redirect: "error",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=utf-8" },
    signal: AbortSignal.timeout(3500), body: JSON.stringify(body),
  });
  const result = await response.json() as { code?: number; data?: { message_id?: string } };
  if (!response.ok || result.code !== 0 || (!messageId && !result.data?.message_id)) {
    throw new Error("Feishu did not confirm the message");
  }
  return messageId ?? result.data!.message_id!;
}

interface Receipt { messageId: string; status: string; actionSince?: string }

// A replay carries only the task ID. Read the latest state under the same per-recipient lease on either Worker.
export function createFeishuTaskDelivery(store: TaskStore, app: FeishuApp): PersonalTaskDelivery {
  const { redis } = app;
  return async taskId => {
    const task = await store.getTask(taskId);
    if (!task || task.privateReviewQuestion) return;
    const requesters = taskRequesterGitLabUserIds(task, await store.listAuditEvents({
      taskId, projectId: task.project.id, actions: ["gitlab_note", "rerun"],
    }));
    await Promise.all(requesters.map(async userId => {
      const lock = "ci-agent:feishu:lock:" + idFor(taskId, userId), owner = randomUUID();
      for (let attempt = 0; !await redis.set(lock, owner, "PX", 15000, "NX"); attempt++) {
        if (attempt >= 60) throw new Error("Task card is still busy");
        await sleep(250);
      }
      try {
        const openId = await app.verifiedOpenId(userId, task.project.id);
        if (!openId) return;
        const uuid = idFor(taskId, userId, openId);
        const key = "ci-agent:feishu:task:" + uuid;
        const current = await store.getTask(taskId);
        if (!current) return;
        const status = personalTaskStatus(current, requesters, userId, app.publicBaseUrl);
        if (!status) return;
        const previous = JSON.parse(await redis.get(key) ?? "null") as Receipt | null;
        const version = JSON.stringify([status.status, status.phase, status.actionSince]);
        if (previous?.status === version) return;
        const content = card(status);
        const messageId = previous
          ? await send(app, { content }, previous.messageId)
          : await send(app, { receive_id: openId, msg_type: "interactive", content, uuid });
        // Updating an existing card silently is insufficient for a new action.
        if (previous && status.actionSince && previous.actionSince !== status.actionSince) {
          await send(app, { receive_id: openId, msg_type: "text", uuid: idFor(uuid, status.actionSince),
            content: JSON.stringify({ text: "任务需要本人操作 " + status.url }) });
        }
        const receipt: Receipt = { messageId, status: version, actionSince: status.actionSince ?? previous?.actionSince };
        await redis.set(key, JSON.stringify(receipt), "EX", 30 * 86400);
      } finally {
        await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", 1, lock, owner);
      }
    }));
  };
}
