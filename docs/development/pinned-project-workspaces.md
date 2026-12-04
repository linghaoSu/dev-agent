# Pinned project workspaces

The AX workspace preparer accepts a project snapshot owned by a task. Its caller supplies the full commit SHA from a trusted project record. The preparer fetches the commit from that project, verifies the exact SHA, and checks it out as a detached HEAD in a directory scoped to the project, task and commit.

Moving the default branch after the caller records the SHA does not change the requested snapshot. Preparation isolates Git configuration from system and user overrides and checks the fetch target before using credentials. The resulting checkout has no Git remote configured. If the requested commit is unavailable from the project, preparation fails without writing a success receipt.
