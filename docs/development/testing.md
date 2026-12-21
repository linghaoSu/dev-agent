# Testing conventions

Verify the affected behavior before submitting a change. Run the smallest relevant regression first, then check the wider path when the change touches a shared contract, an execution backend, or stored data. Include the results and any prerequisites with your pull request.

| Layer | What to cover |
| --- | --- |
| Unit | Event decisions, command parsing, credential resolution, and transformations |
| Store contract | Equivalent observable behavior from the in-memory and PostgreSQL implementations |
| Database integration | Transactions, pagination, migrations, and interrupted work |
| Browser | Actual DOM, input, resize, and navigation behavior in Chromium |
| Execution integration | Started, failed, interrupted, and resumed tasks using synthetic runner inputs |
| End to end | GitLab event, server queue, isolated execution, and reporting as one workflow |

Vitest files live under `tests/`. Use a synthetic project, task, and agent response for reproducible checks. Schema changes should cover a clean database and a database with earlier migrations applied. For runtime recovery, observe the resulting task and remote identity, including the failure path. See [End-to-end verification](./e2e-testing) for fixture rules.

## Console viewport scope

Use desktop browsers for console design, implementation and visual acceptance. A 1440 × 900 viewport matches the desktop fixtures. For the project picker, check the entire focus outline, error message spacing and retry button alignment. Narrow-screen and mobile layouts require no separate adaptation or screenshots. Existing narrow fixtures and historical designs do not define new acceptance criteria.

The GitHub validate job uploads synthetic Chromium screenshots under `console-visual-artifacts`. Fixtures using `tests/helpers/console-visual-capture.ts` can capture after a visible ready signal. Use a feature subdirectory and include the viewport and state in the PNG filename. The helper skips capture when CI has not set `CONSOLE_VISUAL_ARTIFACTS`.

## Runtime checks in GitHub Actions

Changes to Worker routing run the core checks and the affected Docker scenarios. The previous AX control-plane matrix has been retired. Changes to snapshot and guest code still exercise the Docker session lifecycle, fixed-revision workspace, guest routing and Substrate cache reuse. The Vue parity workflow compares Docker with gVisor. The worker cache workflow checks a synthetic OCI index against two disposable registries and a single Substrate worker. These checks use synthetic inputs and do not validate a production deployment.


### Private review chat in the PostgreSQL job

GitHub Actions runs a dedicated browser case with the pinned Codex executable already installed for the gateway suite. The real composer pastes a generated PNG and sends a synthetic code question. A loopback fixture supplies the test viewer to Fastify. PostgreSQL, the worker and signed callback routes handle the question. The synthetic Responses provider holds its first reply until the running Codex turn acknowledges the browser instruction. Both model requests must include the same PNG bytes. The Actor receives the digest only. Chrome must show the guided answer on the original question. The fixture uses no production login, external inference or GitLab writes.
