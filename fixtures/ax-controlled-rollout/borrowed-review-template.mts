import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { databaseClock } from "../../apps/server/src/prisma-store.ts";
import { claimAxSandboxRetirement } from "../../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import type { AxClient, AxTask, AxTaskRef } from "../../packages/runner/src/ax/client.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import type { AxSubstrateReader } from "../../packages/runner/src/ax/substrate-read.ts";

export async function proveBorrowedReviewTemplate(input: {
  db: PrismaClient; client: AxClient; guest: AxGuestClient; substrate: AxSubstrateReader;
  reviewTaskId: string; reviewWorkspace: string; source: AxTask; template: AxTaskRef & { uid: string }; signal: AbortSignal;
}) {
  const { db, client, guest, substrate, source, template, signal } = input;
  const sourceRef = { name: source.metadata.name, atespace: source.metadata.atespace };
  const suspended = await client.getTask(sourceRef, signal);
  assert(suspended?.status?.phase === "Suspended", "Source read kept the original review Actor running");
  assert.equal(suspended.status.id, source.status?.id);
  assert.deepEqual(suspended.metadata.creationTimestamp, source.metadata.creationTimestamp);
  assert.equal(await claimAxSandboxRetirement(db, input.reviewTaskId, await databaseClock(db)), undefined,
    "The original review was eligible for retirement while its Session owns the template");
  const borrowers: AxTask[] = [];
  async function launch() {
    const ref = { name: "ci-ask-source-test-" + randomUUID().replaceAll("-", ""), atespace: template.atespace };
    const created = await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: source.spec.image, command: ["sleep", "infinity"], debug: true,
        pinnedActorTemplateName: template.name, pinnedActorTemplateUid: template.uid } });
    assert(created.status?.pinnedActorUid);
    borrowers.push(created);
    await client.resumePinnedTask(created, created.status.pinnedActorUid, { timeoutMs: 30_000, signal });
    const ready = await client.waitForReady(ref, { timeoutMs: 30_000, signal });
    assert.equal(ready.status?.pinnedActorUid, created.status.pinnedActorUid);
    assert(await client.observeRunningPinnedActorStopCoordinates(ready, template, signal),
      "AX Control failed to prove the distinct borrowed Actor coordinates");
    return ready;
  }
  async function scratch(task: AxTask, script: string) {
    const started = await guest.startProcess(task.metadata, { command: ["sh", "-ec", script], cwd: "/workspace", timeoutMs: 5_000,
      env: { REVIEW_FILE: input.reviewWorkspace + "/example.ts" } }, signal);
    const followed = await guest.followProcess(task.metadata, started.processId, { timeoutMs: 5_000, signal });
    assert.equal(followed.process.processId, started.processId);
    assert.equal(followed.process.exitCode, 0, "A borrowed Guest shared scratch with the review or its peer");
  }
  try {
    const first = await launch();
    const second = await launch();
    assert.notEqual(first.status?.pinnedActorUid, second.status?.pinnedActorUid);
    await scratch(first, 'test ! -e "$REVIEW_FILE" && test ! -e owned-source-probe && touch owned-source-probe');
    await scratch(second, 'test ! -e "$REVIEW_FILE" && test ! -e owned-source-probe && touch peer-source-probe');
    await scratch(first, "test -e owned-source-probe && test ! -e peer-source-probe");
    assert.equal(await claimAxSandboxRetirement(db, input.reviewTaskId, await databaseClock(db)), undefined,
      "The original review was eligible for retirement while both borrowed Actors were running");
  } finally {
    const receipts = await Promise.allSettled(borrowers.map(async saved => {
      const current = await client.getTask(saved.metadata);
      assert(current && current.status?.pinnedActorUid === saved.status?.pinnedActorUid);
      const coordinates = await client.observeRunningPinnedActorStopCoordinates(current, template);
      assert(coordinates, "Borrowed review Actor has no current strict stop coordinates");
      const receipt = await client.stopTaskBackend(saved.metadata, { ...coordinates, operationId: randomUUID() });
      assert.deepEqual(await client.retireStoppedTask(saved.metadata, receipt.identity), receipt);
      assert.equal(await client.getTask(saved.metadata), undefined);
    }));
    const failure = receipts.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  assert.equal((await client.getTask(sourceRef, signal))?.status?.id, source.status?.id);
  assert.equal((await substrate.getActorTemplate(template, signal))?.metadata.uid, template.uid);
  console.log("WebTTY fixture: ordinary review template gave two isolated scratch Guests and survived both exact retirements");
}
