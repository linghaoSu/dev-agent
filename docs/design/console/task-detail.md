# Task detail

The [Open Design keyframe](./task-detail.jpg) uses synthetic data. The console fits actions into the title row to keep short terminal panels usable. The tab rail follows the title and a compact line containing Agent, model and credential source.

The toolbar opens the exact review or comparison for the selected run. The Provenance tab displays the task's saved prompt composition in order. Allow space between each expanded heading and its retained text, and leave source and hash visible for blocks without text.

The Terminal tab follows the Open Design entry-card layout below the tab rail. On narrow panes the action sits under the description. A connected terminal retains its WebTTY output and controls.

| Session state | What the user sees |
| --- | --- |
| Eligible MR workspace | **打开任务终端** and **打开终端** |
| Ended, with a workspace available | **会话已关闭** and **打开终端** |
| Opening | **正在准备终端** until the opening request finishes |
| Existing session, detached | **已有终端会话** and **继续连接** |
| Existing session owned by someone else | **会话已由其他用户打开** |
| Unavailable | **此任务暂不能打开终端**, with the workspace and permission requirements |
| Connected | The WebTTY, its connection status, and its session controls |
