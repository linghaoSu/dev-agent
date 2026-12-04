# Read-only AX review question execution

The evidence-only runner prepares a bounded prompt from the question, a pinned
GitLab diff, and eligible published review notes. It gives Codex the prompt on
stdin. It uses a read-only sandbox, disables external tools and user
configuration, and passes neither a GitLab credential nor a repository
checkout to the CLI. A fresh run requires native Codex OAuth and the verified evidence-only model.
Other model overrides are rejected for this path. Personal sessions retain
their existing model selection. The
workspace initializer checks that the task's dedicated directory is empty.

Recovery observes the previously sealed execution. It does not rebuild the
prompt, fetch new evidence, or launch another CLI process for a recovered
attempt. Existing personal sessions retain their own authorization and
execution path.

The GitHub PostgreSQL job invokes the real pinned Codex CLI against a loopback
HTTPS fixture with synthetic credentials. The fixture exercises API-key and
OAuth authentication, checks the bounded evidence and tool inventory, and
verifies that the authentication marker does not appear in the prompt or
answer. It does not call a hosted model. The job also checks real read-only filesystem
enforcement with the CLI's Linux Landlock sandbox on the hosted runner. The
default sandbox in the actual AX environment remains a separate check.

This change prepares the execution environment. The GitLab entry point, fresh
workspace routing, and the public answer reporter have separate acceptance
criteria before fresh review questions can be enabled.
