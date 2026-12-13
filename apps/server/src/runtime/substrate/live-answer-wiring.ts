import { createTaskRedactor } from "@ci-agent/shared";
import { createLiveAnswerAccess } from "./live-answer-access.ts";
import type { composeNativeTurnAnswers } from "./live-answer-composition.ts";
import { createLiveAnswerDispatch } from "./live-answer-dispatch.ts";
import type { TaskStore } from "../../store.ts";

type Access = Parameters<typeof createLiveAnswerAccess>[0];
type Dispatch = Parameters<typeof createLiveAnswerDispatch>[0];

/** Both sides must share the foreground registry and the signed intake's
 * exchange. Neither the selected text nor the answer is a queue payload. */
export function liveAnswerPorts(answers: ReturnType<typeof composeNativeTurnAnswers>,
  deps: Access & Pick<Dispatch, "gate" | "gitlab"> & {
    store: TaskStore;
    secrets: Array<string | undefined>;
  }) {
  const redactor = createTaskRedactor({ secrets: deps.secrets });
  return {
    nativeTurnAnswers: answers.attachments,
    nativeTurnDispatch: createLiveAnswerDispatch({
      store: deps.store, gate: deps.gate, gitlab: deps.gitlab,
      authorize: createLiveAnswerAccess(deps),
      turns: answers.attachments, execute: answers.execute,
      register: answers.bridge.register, attempts: answers.attempts,
      projectPrompt: async id => (await deps.store.getProjectSettings(id)).projectPrompt,
      redact: value => redactor.redact(value),
    }),
  };
}
