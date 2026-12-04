# 使用 Dev Agent

使用对项目有访问权限的 GitLab 账号。浏览器控制台可以查看任务状态、审查结果和当前可用的会话操作。用个人账号在 GitLab 评论中发送斜杠命令。

## 审查合并请求

- 评论 `/review` 将审查入队。可附上审查重点，例如 `/review 请重点检查重试行为`。
- 使用默认触发方式时，把机器人设为 MR 审查人也可触发。首次验收选一种方式。
- 从状态评论或报告打开可用的审查视图。视图展示该次审查的差异和意见。悬停信息取决于语言、依赖安装情况和被审查的版本。

## 请求并批准改动

在 MR 评论 `/fix <要求>` 来申请修复计划。用 `/plan status` 查看状态、`/plan revise <反馈>` 请求修订；计划就绪后，用 `/plan approve` 启动实施。实施任务可能写入源分支。具备相应权限的作者可用 `/fix --no-plan <要求>` 跳过计划审批。用 `/help` 查看当前上下文的命令和权限。

控制台提供内置计划审批。Plannotator 文档内批注需要[部署者自建的服务端镜像](../operations/deploy.md)。

## 从命令行查看任务

部署包含 CLI 构建时，可从该部署下载 CLI。根据控制台中的任务 ID 运行：

```bash
ci-agent attach <task-id> --server https://agent.example.com
```

在浏览器中按提示用 GitLab 账号授权。无会话令牌的 attach 仅查看输出。启用任务控制的部署上，`ci-agent connect` 可在首次输入时另行申请控制权限。授权和断开方式见 CLI 的 `--help`。

## 部署限制

建议用 Docker、Codex 和一次性 GitLab 项目起步。标准 Runner 也包含 OpenCode。Claude Code 和 Cursor 需要[部署者自建镜像](../operations/agent-addons.md)。AX 需要独立集群与配置，浏览器工具和批注也各有部署前置条件。

GitHub 用于开发和发布。应用目前通过 GitLab webhook 接收合并请求事件。

## 专题指南

- [接入仓库](./connect-repository.md)
- [命令参考](./commands.md)
- [Web 控制台](./console.md)
- [凭证](./credentials.md)
- [交互会话](./session.md)
- [命令行查看与控制](./cli-watch.md)
