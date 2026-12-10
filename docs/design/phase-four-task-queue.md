# Phase 4 task queue

The approved Open Design console places the queue and task detail side by side. The queue header contains the object and matching-run counts, a personal attention disclosure, project scope, and status filters. Four aligned columns show the object, MR or Issue identifier, matching runs, and last activity. Click the whole object row to expand or collapse it. Indent review work below the run that produced it.

The fixture shows `fe-agent` MR `!205` with two runs and `admin-console` Issue `#88` with one. The newest matching run provides the object's position and status. When choosing a status, keep the selected run if it still matches, otherwise choose a matching run from the same object when available, or the first visible object. Direct links preserve the selected task and its access checks.

The attention disclosure shows verified data. The console can identify a pending plan submitted by the current user and can verify their permission to review it. An empty disclosure shows that no such plans need attention.

At a narrow viewport, the queue keeps the four columns and shows the task detail after a user selects a run. A return action brings back the same queue. A direct task link can open the detail immediately.

Open Design captures use synthetic records and show the starred queue with an expanded MR.

- [Desktop, 1440 × 900](./phase-four/task-queue-desktop.png)
- [Narrow, 390 × 844](./phase-four/task-queue-narrow.png)
