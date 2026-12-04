# Dev Agent

Dev Agent runs repository automation and review sessions. The project provides a
server, a browser console, a command-line client, and Docker or AX-based worker
runtimes. GitLab is the application integration. GitHub hosts the source and
release pipeline.

Use Node.js 26, the pnpm version in `package.json`, and Go 1.25 for the CLI.
Node.js 26 does not bundle Corepack. To use it for pnpm, install it with
`npm install --global --ignore-scripts corepack@0.36.0`, then run `corepack enable`.
Install dependencies with `pnpm install --frozen-lockfile` and run `pnpm dev`
for development. A working deployment also needs PostgreSQL, Redis, and an
authorized GitLab instance. Set `GITLAB_URL` for a self-managed instance.

GitHub Actions checks TypeScript, the CLI, and PostgreSQL behavior. A completed
release carries `deployment-manifest.json` with the source commit and immutable
container image references. AX image builds are verified separately.

See [deployment with Compose](docs/operations/deploy.md) for environment setup.
