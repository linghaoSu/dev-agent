import assert from "node:assert/strict";

// Only this injected transport sees the synthetic tenant token. No fetch or Feishu SDK calls.
export function mockFeishu(base: string) {
  const cards = new Map<string, { id: string; taskId: string; user: number; phases: string[] }>();
  const alerts: number[] = [];
  const attempts: string[] = [];
  const mistakes: unknown[] = [];
  const lookup = (taskId: string, user: number) => cards.get(taskId + "/" + user);
  const request: typeof fetch = async (input, init) => {
    try {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://open.feishu.cn");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer synthetic");
      const body = JSON.parse(String(init?.body));
      const content = JSON.parse(body.content);
      const create = init?.method === "POST";
      const root = "/open-apis/im/v1/messages";
      if (create) {
        assert.equal(url.pathname + url.search, root + "?receive_id_type=open_id");
        assert.match(body.uuid, /^[a-f0-9]{40}$/);
        assert.match(body.receive_id, /^ou_fixture_[78]$/);
        if (body.msg_type === "text") {
          assert(content.text.includes(base + "/?task="));
          alerts.push(Number(body.receive_id.at(-1)));
          return Response.json({ code: 0, data: { message_id: "om_alert" } });
        }
        assert.equal(body.msg_type, "interactive");
        if (body.receive_id === "ou_fixture_8" && attempts.length < 2) {
          attempts.push(body.uuid);
          if (attempts.length === 1) return Response.json({ code: 230013 });
          assert.equal(attempts[0], attempts[1]);
        }
      } else {
        assert.equal(init?.method, "PATCH");
        assert.deepEqual(Object.keys(body), ["content"]);
      }
      assert.equal(content.config.update_multi, true);
      const link = new URL(content.elements[1].actions[0].url);
      assert.equal(link.origin, base);
      const taskId = link.searchParams.get("task")!;
      assert(taskId && content.elements[0].text.content.includes(taskId));
      assert(content.elements[0].text.content.includes("fixture/project-11"));
      const title = content.header.title.content;
      const labels: Record<string, string> = { 任务排队中: "queued", 任务运行中: "running", 任务需要本人操作: "action_required",
        任务已完成: "succeeded", 任务失败: "failed", 任务已取消: "cancelled" };
      const phase = labels[title];
      assert(phase);
      if (create) {
        const user = Number(body.receive_id.at(-1));
        assert(!lookup(taskId, user), "duplicate initial card");
        const id = "om_fixture_" + cards.size;
        cards.set(taskId + "/" + user, { id, taskId, user, phases: [phase] });
        return Response.json({ code: 0, data: { message_id: id } });
      }
      const card = [...cards.values()].find(item => url.pathname === root + "/" + item.id);
      assert(card && card.taskId === taskId);
      assert.notEqual(card.phases.at(-1), phase, "duplicate update");
      card.phases.push(phase);
      return Response.json({ code: 0 });
    } catch (error) { mistakes.push(error); throw error; }
  };
  return { request, lookup, alerts, attempts, mistakes, cards };
}
