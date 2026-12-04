# Dev Agent

[Documentation](https://linghaosu.github.io/dev-agent/) · [简体中文](README.zh-CN.md)

Dev Agent runs code reviews and development tasks for GitLab projects. Ask for a review in a merge request, track the task in your browser, and read the result on the same merge request. GitHub hosts the source, documentation, and builds.

## Deploy your own instance

The [Docker Compose quickstart](docs/guide/getting-started.md) takes you from a clean checkout to a first review on a disposable GitLab project. Start with a Linux amd64 Docker host, a hostname reachable from GitLab, a GitLab OAuth application, a bot account, and credentials for your chosen coding agent. The guide builds and verifies images in GitHub Actions, then pulls them onto the deployment host to start the web console, server, PostgreSQL, and Redis.

The standard runner includes Codex and OpenCode. See [deployment options](docs/operations/deploy.md) for release images and [agent add-ons](docs/operations/agent-addons.md) for operators who need other runtimes.

## Run a review

1. Sign in to the console through GitLab, connect a project, and bind an authorized credential to its Codex runner.
2. Open a merge request in that project and comment `/review`.
3. Follow the task in the console and read the report on the merge request.

The [usage guide](docs/guide/using-dev-agent.md) also covers fix plans, approval, and following task output from the CLI.

## Roadmap

The [roadmap](docs/roadmap.md) links the work by stage. [GitHub Issues](https://github.com/linghaoSu/dev-agent/issues) holds the plans and acceptance criteria. The [GitHub Projects board](https://github.com/users/linghaoSu/projects/4) shows their current status. Link each implementation pull request to its tracking issue.

## Develop locally

Use Node.js 26, the pnpm version declared in `package.json`, and Go 1.25.0 for the CLI. Integrated development also needs PostgreSQL, Redis, and an authorized GitLab instance. Set `GITLAB_URL` when using self-managed GitLab.

```sh
npm install --global --ignore-scripts corepack@0.36.0
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

To work on the documentation, run `pnpm docs:dev`. GitHub Actions validates the application, CLI, database behavior, browser interactions, and container builds.
