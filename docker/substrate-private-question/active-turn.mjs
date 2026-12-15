// One private Actor, one ephemeral thread and one turn. The caller must first
// authenticate a server directive bound to its authorized private question.
// No browser-supplied native method, thread, or turn identifier is trusted.
export function privateTurnControl(binding, rpc, signal) {
  const { runId, actorUid, inputSha256, threadId, turnId } = binding;
  if (![runId, actorUid, inputSha256, threadId, turnId].every(value => typeof value === "string" && value)
      || !/^[a-f0-9]{64}$/.test(inputSha256)) throw new Error("missing_private_binding");
  let closed = false;
  let busy = false;
  let next = 1;
  function close() { closed = true; }
  return {
    close,
    async apply(command) {
      signal.throwIfAborted();
      if (busy || closed || command?.runId !== runId || command.actorUid !== actorUid ||
          command.inputSha256 !== inputSha256 || command.sequence !== next) throw new Error("inactive_private_turn");
      const interrupt = command.kind === "interrupt";
      if (!interrupt && (command.kind !== "steer" || next > 4 || typeof command.text !== "string" ||
          !command.text.trim() || command.text.length > 4000)) throw new Error("invalid_private_direction");

      // Consume the sequence before the write. An ambiguous native result
      // retires this controller rather than trying against a subsequent turn.
      busy = true;
      next++;
      try {
        if (interrupt) close();
        const result = interrupt
          ? await rpc("turn/interrupt", { threadId, turnId })
          : await rpc("turn/steer", { threadId, expectedTurnId: turnId,
            input: [{ type: "text", text: command.text, text_elements: [] }] });
        signal.throwIfAborted();
        if (!result?.result || result.error || (!interrupt && (closed || result.result.turnId !== turnId))) {
          throw new Error();
        }
      } catch {
        close();
        throw new Error("private_direction_unconfirmed");
      } finally {
        busy = false;
      }
    },
  };
}
