# Dev Agent

[English](README.md)

Dev Agent 用于仓库自动化和代码审查，提供服务端、浏览器控制台、命令行客户端，以及 Docker 或 AX 运行环境。GitHub 托管源码、问题和构建工作流。应用通过 GitLab 登录，处理合并请求、议题、评论和 webhook。

- [使用 Docker Compose 开始部署](docs/zh/guide/getting-started.md)，从源码构建镜像，在一次性 GitLab 项目里完成首次评审。
- [日常使用](docs/zh/guide/using-dev-agent.md)，审查变更、批准修复计划，并在控制台或 CLI 查看任务。
- [部署和可选组件](docs/zh/operations/deploy.md)。
- [公开路线图](docs/zh/roadmap.md)。

本地开发使用 Node.js 26、`package.json` 指定的 pnpm 版本，以及用于构建 CLI 的 Go 1.25.0。Node.js 26 需自行安装 Corepack，可执行 `npm install --global --ignore-scripts corepack@0.36.0` 和 `corepack enable`。用 `pnpm install --frozen-lockfile` 安装依赖，再运行 `pnpm dev`。完整集成还需要 PostgreSQL、Redis 和已获授权的 GitLab 实例。自建 GitLab 请设置 `GITLAB_URL`。

GitHub Actions 验证 TypeScript、CLI、PostgreSQL、浏览器和镜像构建。从源码部署无需等待容器镜像发布。
