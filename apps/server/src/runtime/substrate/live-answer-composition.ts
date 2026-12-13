import type { PrismaClient } from "@prisma/client";
import type { ExecuteSubstratePrivateQuestion } from "../../ports/review-view-question.ts";
import type { ActorRunStore } from "./actor-run-store.ts";
import { postgresLiveAnswerAttempts } from "./live-answer-attempt.ts";
import { createLiveAnswerBridge } from "./live-answer-bridge.ts";
import { NativeTurnAttachments } from "./session-turn-attachment.ts";
import { SessionTurnGrants } from "./session-turn-grants.ts";

/** One process-local attachment registry for foreground authorization and the
 * Worker. The signed intake can only see its explicitly registered exchange. */
export function composeNativeTurnAnswers(db: Pick<PrismaClient, "$transaction">, runs: Pick<ActorRunStore, "get">,
  execute: ExecuteSubstratePrivateQuestion) {
  const grants = new SessionTurnGrants(db);
  return {
    attachments: new NativeTurnAttachments(grants), current: grants.current.bind(grants),
    bridge: createLiveAnswerBridge(runs), attempts: postgresLiveAnswerAttempts(db), execute,
  };
}
