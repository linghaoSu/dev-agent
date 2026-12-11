import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { NormalSessionProofTerminal } from "./terminal.mts";

export async function completeFixtureConsent(terminal: NormalSessionProofTerminal, signal: AbortSignal) {
  await terminal.waitForReady(signal);
  for (;;) {
    const screen = await terminal.visible();
    if (screen.includes("Trust this folder?") && screen.includes("Trust and continue")) {
      // The ordinary keyed provider is already configured for this synthetic repository.
      terminal.input("\r");
      return;
    }
    assert.equal(terminal.closed, undefined, "The terminal closed before the synthetic workspace consent");
    await delay(100, undefined, { signal });
  }
}

export async function submitFixtureMessage(terminal: NormalSessionProofTerminal, signal: AbortSignal) {
  const message = "Session proof message";
  terminal.paste(message);
  while (!(await terminal.visible()).includes(message)) {
    assert.equal(terminal.closed, undefined, "The terminal closed before drawing the fixture input");
    await delay(100, undefined, { signal });
  }
  terminal.input("\r");
}

export async function verifyWarningAndAcceptedInput(terminal: NormalSessionProofTerminal, signal: AbortSignal) {
  const first = await terminal.waitForWarningThroughProxy(40_000, signal);
  assert.ok(first.closeAt);
  const draft = "Keep this fixture session open";
  terminal.paste(draft);
  await terminal.waitForWarningReset(first, signal);
  while (!(await terminal.visible()).includes(draft)) {
    assert.equal(terminal.closed, undefined, "The terminal closed before drawing input after the warning");
    await delay(100, undefined, { signal });
  }
}
