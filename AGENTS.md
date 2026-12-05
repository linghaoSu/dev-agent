# Development instructions

Keep product code, synthetic fixtures, and external integration boundaries
separate. Do not commit real credentials, production logs, captured repository
contents, private deployment details, or internal infrastructure addresses.

Use the repository's GitHub Actions workflows to run tests. Do not run tests or
Docker builds on the workstation. Keep database integration and image builds
in isolated remote CI.

## Review scope and defensive checks

- Fix regressions in supported workflows and concrete paths to authorization
  bypass, data exposure, data loss, or cross-task state corruption. State the
  entry point, trigger, and observable impact. Address security and integrity
  defects even when the trigger is rare.
- Reuse existing validation and fallback behavior. Check the dependency forms
  used by the repository at module boundaries. Fall back to full review when
  index coverage cannot be verified. Track low-impact cases outside the current
  acceptance criteria separately when they warrant follow-up.
- When review repeatedly finds false positives, rare syntax, or unpromised
  compatibility in the same guard, stop adding cases. Simplify it to one
  verifiable invariant and use a supported entry point and representative
  regression coverage to prove the change. Record the risk decision and keep
  the existing merge gates.
