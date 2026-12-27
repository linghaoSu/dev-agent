# Development instructions

Keep product code, synthetic fixtures, and external integration boundaries
separate. Do not commit real credentials, production logs, captured repository
contents, private deployment details, or internal infrastructure addresses.

Use the repository's GitHub Actions workflows to run tests. Do not run tests or
Docker builds on the workstation. Keep database integration and image builds
in isolated remote CI.

Keep user-facing task features in sync across Docker and Substrate. Exercise
the same synthetic scenario on both backends and report any differences in
behavior or evidence. See [backend parity](docs/development/testing.md#docker-and-substrate-parity).

## Product design

Design and review the console for desktop browsers only. Narrow-screen and
mobile layouts are outside the acceptance criteria. See
[console viewport scope](docs/development/testing.md#console-viewport-scope).

Use Open Design for Dev Agent's new interfaces, redesigns, and prototypes.
Reuse the Dev Agent design project and the console's existing components and
styles. Export the prototype or key screens for review under `docs/design/`
before implementing the approved design. Use synthetic data in any exported
prototype or screenshot.

Prefer existing console components and installed UI libraries. For missing
interactions such as onboarding steps and guided tours, use a maintained,
compatible component where possible. Keep custom code focused on product
rules, permissions, and server state.

## Review scope and defensive checks

- Fix regressions in supported workflows and concrete paths to authorization
  bypass, data exposure, data loss, or cross-task state corruption. State the
  entry point, trigger, and observable impact. Address security and integrity
  defects even when the trigger is rare.
- Reuse existing validation and fallback behavior. Check the dependency forms
  used by the repository at module boundaries. Fall back to full review when
  index coverage cannot be verified. Track low-impact cases outside the current
  acceptance criteria separately when they warrant follow-up.
- Before requesting a new guard, check what the supported caller and existing
  boundary already guarantee. Remove redundant guards and their tests when
  they protect the same invariant from the same failure. Keep independent
  checks where separate trust boundaries or failure modes require them.
- When review repeatedly finds false positives, rare syntax, or unpromised
  compatibility in the same guard, stop adding cases. Simplify it to one
  verifiable invariant and use a supported entry point and representative
  regression coverage to prove the change. Explain redundant or out-of-scope
  defensive requests in their review threads and resolve those discussions.
- Merge when applicable CI passes and all actionable review feedback is
  addressed. Bot approval is optional. Delete the source branch after merge.
