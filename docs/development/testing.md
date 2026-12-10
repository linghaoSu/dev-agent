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

The GitHub validate job uploads synthetic Chromium screenshots under `console-visual-artifacts`. Fixtures using `tests/helpers/console-visual-capture.ts` can capture after a visible ready signal. Use a feature subdirectory and include the viewport and state in the PNG filename. The helper skips capture when CI has not set `CONSOLE_VISUAL_ARTIFACTS`.
