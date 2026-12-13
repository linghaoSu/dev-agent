import type { SubstrateControlClient, SubstrateRef } from "@ci-agent/runner/src/substrate/control.ts";
import type { ActorRun } from "./actor-run-store.ts";
import { actorTemplateComparisonKey } from "./review-template.ts";
import type { BoundSessionBoot } from "./session-boot-store.ts";
import { sessionActorTemplate } from "./session-template.ts";

const same = (a: SubstrateRef, b: SubstrateRef) => a.atespace === b.atespace && a.name === b.name;

/** A deployment change cannot upgrade an existing Actor. Check its recorded
 * template and the live definition without creating or repairing either one. */
export async function supportsTurnBoot(
  control: Pick<SubstrateControlClient, "getActor" | "getActorTemplate">,
  plan: Parameters<typeof sessionActorTemplate>[0],
  run: ActorRun,
  boot: BoundSessionBoot,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || run.runId !== boot.sessionId || run.sessionId !== boot.sessionId ||
    run.taskId !== boot.taskId || run.targetSha !== boot.headSha || run.progress.actorUid !== boot.actorUid ||
    run.actor.atespace !== plan.atespace || run.sourceCache ||
    (run.progress.state !== "starting" && run.progress.state !== "running")) return false;
  try {
    const { template, version } = sessionActorTemplate(plan);
    if (run.templateVersion !== version || !same(run.actorTemplate, template.metadata)) return false;
    const [actor, actual] = await Promise.all([
      control.getActor(run.actor, signal),
      control.getActorTemplate(template.metadata, signal),
    ]);
    return !signal.aborted && !!actor && !!actual && !actor.metadata.deleteTime && !actual.metadata.deleteTime &&
      !actor.sourceTag && actor.metadata.uid === boot.actorUid && same(actor.metadata, run.actor) &&
      same(actor.actorTemplate, template.metadata) && same(actual.metadata, template.metadata) &&
      actorTemplateComparisonKey(actual) === actorTemplateComparisonKey(template);
  } catch {
    // Failing to prove the optional capability must not break the terminal.
    return false;
  }
}
