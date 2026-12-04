# Skill packages

A skill package is a Git repository or npm package containing `skills/<name>/SKILL.md`. Registration records its source and visibility. Sync reads the package and creates the snapshot that can be used in tasks.

## Role slots and selection

Bind a synced skill to a role slot at an authorized project or group scope. The task resolves the applicable binding and materializes its files for the agent. Registration makes a package available for selection. A binding makes a skill eligible for a specific role.

When changing skill selection, cover precedence, visibility, missing or outdated snapshots, and the affected runner. Use the console's skills panel to inspect which skills were loaded for the task.
