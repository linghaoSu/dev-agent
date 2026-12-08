const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const itemId = /^[a-zA-Z0-9_.-]{1,128}$/;

function requestId(value) {
  return Number.isSafeInteger(value) || (typeof value === "string" && value.length > 0 && value.length <= 128);
}

function nonZeroUuid(value) {
  return typeof value === "string" && uuid.test(value) && value !== "00000000-0000-0000-0000-000000000000";
}

/** Observe the original TUI connection inside the Runner. Publish only completed text item identities. */
export function createDockerNativeCodexObservation(workspace, publish) {
  let pending;
  let thread;
  let turn;

  function request(message) {
    const params = message?.params;
    if (!requestId(message?.id) || !params) return;
    if (message.method === "turn/start" && thread && params.threadId === thread) {
      // An already running native turn may finish while the TUI is queueing
      // another. Neither completion can be attributed if the requests overlap.
      turn = turn ? undefined : { requestId: message.id, items: new Map() };
      return;
    }
    if ((message.method !== "thread/start" && message.method !== "thread/resume") || params.ephemeral === true) return;

    const overlap = pending !== undefined;
    // A user may start or resume a different thread. A receipt must come from
    // the matching native response, never a broadcast for a different client.
    thread = turn = undefined;
    pending = undefined;
    if (overlap || (params.cwd !== undefined && params.cwd !== null && params.cwd !== workspace) ||
        (message.method === "thread/resume" && (!nonZeroUuid(params.threadId) || params.path || params.history))) return;
    pending = { id: message.id, thread: message.method === "thread/resume" ? params.threadId : undefined };
  }

  function finishTurn() {
    if (!turn?.completed || !turn.confirmed) return;
    const completed = turn;
    turn = undefined;
    const types = [...completed.items.values()];
    if (types.includes("userMessage") && types.includes("agentMessage")) {
      publish({ threadId: thread, turnId: completed.id, items: [...completed.items].map(([id, type]) => ({ id, type })) });
    }
  }

  function server(message) {
    if (pending && message?.id === pending.id) {
      const selected = pending;
      pending = undefined;
      const result = message.result?.thread;
      if (!message.error && result?.cwd === workspace && nonZeroUuid(result.id) &&
          (selected.thread === undefined || selected.thread === result.id)) thread = result.id;
      return;
    }
    if (turn && message?.id === turn.requestId) {
      const id = message.result?.turn?.id;
      if (message.error || !nonZeroUuid(id) || (turn.id !== undefined && turn.id !== id)) turn = undefined;
      else {
        turn.id = id;
        turn.confirmed = true;
        finishTurn();
      }
      return;
    }
    const event = message?.params;
    if (!thread || !turn || event?.threadId !== thread) return;

    if (message.method === "turn/started" && nonZeroUuid(event.turn?.id)) {
      if (turn.id === undefined) turn.id = event.turn.id;
      return;
    }
    if (message.method === "item/completed" && turn.id && event.turnId === turn.id) {
      const item = event.item;
      if (item?.type !== "userMessage" && item?.type !== "agentMessage") return;
      if (typeof item.id !== "string" || !itemId.test(item.id) ||
          (turn.items.has(item.id) ? turn.items.get(item.id) !== item.type : turn.items.size === 32)) {
        turn = undefined;
        return;
      }
      turn.items.set(item.id, item.type);
      return;
    }
    if (message.method === "turn/completed" && turn.id && event.turn?.id === turn.id) {
      if (event.turn.status !== "completed") turn = undefined;
      else {
        turn.completed = true;
        finishTurn();
      }
    }
  }

  return { request, server, invalidate() { pending = thread = turn = undefined; } };
}
