# Development instructions

Keep product code, synthetic fixtures, and external integration boundaries
separate. Do not commit real credentials, production logs, captured repository
contents, private deployment details, or internal infrastructure addresses.

Use the repository's GitHub Actions workflows to run tests. Do not run tests or
Docker builds on the workstation. Keep database integration and image builds
in isolated remote CI.
