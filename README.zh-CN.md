# Dev Agent

[中文文档](https://linghaosu.github.io/dev-agent/zh/) · [English](README.md)

Dev Agent 为 GitLab 项目执行代码评审和开发任务。你可以在合并请求中发起评审，在浏览器里查看进展，并在同一条合并请求里读到结果。源码、文档和构建工作流托管在 GitHub。

## 自行部署

使用[官方发布版](docs/zh/operations/deploy.md#release-setup)时，在对应版本的检出目录运行 `bash deploy/release.sh guide "$tag"`。先选择在本机 Docker 或已有外部 Substrate 集群上运行任务，两种方式都用 Compose 部署 Dev Agent 服务。核对预检结果后再确认启动。

准备一台 Linux amd64 Docker 主机、GitLab 能访问的域名、GitLab OAuth 应用、机器人账号以及所选编码 Agent 的凭证。[源码部署指南](docs/zh/guide/getting-started.md)介绍在 GitHub Actions 中构建镜像和在一次性 GitLab 项目中完成首次评审的方法。标准 Runner 包含 Codex 和 OpenCode，其他运行环境见[可选 Agent 扩展](docs/zh/operations/agent-addons.md)。

## 发起评审

1. 使用 GitLab 账号登录控制台，接入项目，并为项目的 Codex Runner 绑定已授权的凭证。
2. 在项目中打开合并请求，发表评论 `/review`。
3. 在控制台跟踪任务，回到原合并请求查看报告。

[日常使用指南](docs/zh/guide/using-dev-agent.md)还介绍了如何生成和批准修复计划，以及如何通过 CLI 跟踪任务输出。

## 路线图

[路线图](docs/zh/roadmap.md)按阶段链接工作项。[GitHub Issues](https://github.com/linghaoSu/dev-agent/issues)记录计划和验收条件，[GitHub Projects 看板](https://github.com/users/linghaoSu/projects/4)展示阶段状态。实施 PR 请链接到对应的 Issue。

## 本地开发

使用 Node.js 26、`package.json` 指定的 pnpm 和 Go 1.25.0。运行完整集成环境还需 PostgreSQL、Redis 和已授权的 GitLab 实例。自建 GitLab 请设置 `GITLAB_URL`。

```sh
npm install --global --ignore-scripts corepack@0.36.0
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

修改文档时可运行 `pnpm docs:dev`。GitHub Actions 验证应用、CLI、数据库、浏览器交互和镜像构建。
