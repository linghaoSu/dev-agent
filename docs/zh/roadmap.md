# 公开路线图

[English](../roadmap.md)

[GitHub Issues](https://github.com/linghaoSu/dev-agent/issues)记录计划、验收条件和验证结果。[GitHub Projects 看板](https://github.com/users/linghaoSu/projects/4)展示各阶段的当前状态。实施 PR 请链接到对应的跟踪 Issue，以便在原处查看改动和验收记录。

## 源码已提供

- Docker Compose 部署包含 PostgreSQL、Redis、浏览器控制台，并由服务端按任务启动容器。
- 支持 GitLab 项目接入、MR 审查及审查视图，并为支持的任务提供计划审批。CLI 可以经 GitLab 授权跟踪任务输出。
- 标准 Runner 提供 Codex 和 OpenCode。AX 镜像、Plannotator、Claude Code 和 Cursor 各有独立部署要求。

## 阶段跟踪 Issue

- [阶段二 · AX 功能补全](https://github.com/linghaoSu/dev-agent/issues/6)
- [阶段三 · 运行环境接口](https://github.com/linghaoSu/dev-agent/issues/7)
- [阶段四 · 控制台重设计](https://github.com/linghaoSu/dev-agent/issues/8)

## 下一步验收

| 里程碑 | 验收标准 |
| --- | --- |
| 复现全新 Docker 部署 | 部署者按公开指南在干净的 Linux amd64 主机上迁移新数据库，并在一次性 GitLab 项目中验证 OAuth 登录、带共享密钥的 webhook、一次完整审查及同一 MR 的报告。 |
| 验证首个可安装的 GitHub 发布 | 带标签的提交生成由不可变镜像引用组成的 manifest。部署者拉取精确引用，通过同样的部署检查，并验证 CLI 下载和授权。 |
| 完成 AX 运维指引 | 用精确 AX 镜像在独立测试环境证明已认证的工位分配、任务启动、会话输入输出和清理。单独记录范围和前置条件。 |

GitHub PR 接入与 GitHub 用户登录暂未实现。里程碑表示验收工作，日期和可用性以实际回执为准。
