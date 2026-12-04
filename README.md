# Dev Agent

[简体中文](README.zh-CN.md)

Dev Agent runs repository automation and review sessions. It provides a server,
a browser console, a command-line client, and Docker or AX worker runtimes.
GitHub hosts the source, issues, and build pipeline. The application connects
to GitLab for sign-in, merge requests, issues, comments, and webhooks.

- [Get started with Docker Compose](docs/guide/getting-started.md). Build the
  images from source, connect a disposable GitLab project, and run a first review.
- [Use Dev Agent](docs/guide/using-dev-agent.md). Review changes, approve a
  fix plan, and follow work in the console or CLI.
- [Deployment and optional components](docs/operations/deploy.md).
- [Public roadmap](docs/roadmap.md).

For development, use Node.js 26, the pnpm version in `package.json`, and Go
1.25.0 for the CLI. Node.js 26 does not bundle Corepack. To use it, run
`npm install --global --ignore-scripts corepack@0.36.0` and `corepack enable`.
Install dependencies with `pnpm install --frozen-lockfile` and run `pnpm dev`.
An integrated development environment also needs PostgreSQL, Redis, and an
authorized GitLab instance. Set `GITLAB_URL` for a self-managed instance.

GitHub Actions checks TypeScript, the CLI, PostgreSQL, browsers, and container
builds. The source-build guide works without a published container release.
