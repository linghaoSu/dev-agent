# Phase four visual evidence

The Dev Agent Open Design export in `docs/design/phase-four/console.html`
contains the original synthetic prototype. Its SHA-256 starts with
`796f7849`, the same revision recorded by the starred queue fixture.
The export contains historical examples
and controls. Follow the current product requirements for behavior, including
the automatic fallback to all tasks when the initial starred queue is empty.

## Capture contract

The GitHub Actions validation job already provides headless Chrome, Noto CJK
fonts and `CONSOLE_VISUAL_ARTIFACTS`. Its synthetic browser fixtures exercise
the React console, assert their state and save PNGs. After the suites finish,
Vitest opens a disposable profile for the design export. The temporary copy
hides only the prototype options strip and blocks external resources. It
shares neither storage nor API sessions with the application.

| Open Design frames | Console fixture | Comparison |
| --- | --- | --- |
| 10, 28–29, 36 | `queue/{desktop,narrow}` and light variants | Starred queue with four objects, expanded MR !205 and its two review children. Compare navigation and queue through the design divider. |
| 36, 38 | `tasks/{desktop,narrow}-review-overview` | MR !205 review overview with three findings. Capture only the inspector at the fixture size. |
| 11, 15 | `project-directory/project-list-*`, `onboarding/connect-default-desktop` | Seven connected projects, three stars, initial empty connection dialog. Compare the dialog inside its design bounds. |
| 23 | `shell/desktop-account` | Two open destinations for Alice. Compare only the upper right controls. |
| 24–27 | `credentials/credentials-*` | Three personal credentials, two verified and one pending. Open the first row menu on narrow screens. |
| 47–48, 50–51 | `skills/skills-*` | Open fe-review, its first skill file, the five bindings and the registration form. |
| 47–48 | `skills/skills-file-narrow` | Keep the first-screen detail capture. Separately scroll both documents to the expanded vue-strict file and compare the design's text box without scaling. |
| 52–54 | `usage/phase4-*` | Global December 1–7 and fe-agent December 4–10 on desktop, December 4–7 on narrow screens, in Shanghai. The earlier seven-day narrow capture has a different date range. |

The group settings page has a separate `pixel-comparison/groups.json` report.
It compares `groups/group-{desktop,narrow}` and both light variants against
`?page=group&group=ndx%2Ffrontend-engineering` in the same Open Design export.
The original 25 frames and one skill file comparison remain in `metrics.json`.
The extra `group-edit` capture exercises an unsaved skill and a saved preference
and has no matching design frame. Group forms retain their actual save units.
The visible ignore rules, runner count and permission facts can differ from the
prototype. No membership role or inherited credential is inferred from a project.

Capture at the actual screenshot dimensions with device scale 1. Standard
sizes are 1440 × 900, 390 × 844 and 1920 × 1080. Keep distinct dark and
light captures. The task terminal, activity timeline and provenance panels
are excluded by request. The desktop task detail fixture renders the panel
in isolation. Keep the design's 1440-pixel desktop media queries and move
that panel to the origin for a clip at the same size as the fixture.

## Reading the artifact

Open `console-visual-artifacts/pixel-comparison/metrics.json` next to the
original captures. Each measured cell links by name to the console PNG
and records the synthetic design query, including any applied date range.
The flattened name identifies its full reference PNG and cropped diff PNG.
Bounds are [left, top, width, height] in CSS pixels. Neither image is scaled
or registered to compensate for misalignment.

The report counts changed pixels, absolute RGB channel differences over 16
(amber and pink) and over 40 (pink). Gray preserves context from the console.
Check large uniform areas against the theme palette and shifted edges against
the layout boxes. Inspect text, timestamps, role-specific actions and focus
rings separately. Chromium font rasterization and changed copy can also affect
the counts. A measurement by itself is not a visual pass. A missing capture
leaves that comparison open. No automatic baseline generation or acceptance
threshold is enabled.

For before-and-after comparisons, keep only cells with the same name,
reference revision, viewport, bounds, theme and synthetic state. Newly
introduced captures have no earlier score. Document differences in fixture
copy and privileges alongside any numerical change.
