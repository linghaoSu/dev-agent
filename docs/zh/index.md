---

## 任务如何运行

1. GitLab 的合并请求、议题或评论触发任务。
2. Agent 在隔离的 Docker 或 AX 工作区中执行。可在控制台查看进展。
3. Dev Agent 将结果回写到 GitLab。实施任务可先经过方案审批，再由 Agent 修改代码。
layout: home

hero:
  name: Dev Agent
  text: 在 GitLab 中审查代码、处理议题
  tagline: 在你控制的基础设施上，让编程 Agent 在隔离工作区中执行任务。
  actions:
    - theme: brand
      text: 部署 Dev Agent
      link: /zh/guide/getting-started
    - theme: alt
      text: 浏览文档
      link: /zh/overview

features:
  - title: 日常使用
    details: 发起审查、批准方案，或在控制台跟进任务。
    link: /zh/guide/using-dev-agent
  - title: 部署与运维
    details: 配置 GitLab 权限、Runner 镜像、存储和升级。
    link: /zh/operations/deploy
  - title: 参与开发
    details: 了解从 Webhook 到 Runner 的任务链路，并验证你的改动。
    link: /zh/development/
---
