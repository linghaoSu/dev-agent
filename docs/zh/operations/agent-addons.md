# 部署者自建 Agent 镜像

[English](../../operations/agent-addons.md)

公共 Runner 内置 Codex 和 OpenCode，公共 AX Runner 继承同一组 Agent。启用 Claude Code 或 Cursor 前，需要提供兼容的自建镜像。

## 经授权构建

使用隔离的远端 CI。确认已有授权覆盖原厂 CLI 的安装、运行，以及向目标使用者分发派生镜像。镜像内不要存用户凭证，用户使用厂商提供的认证方式。构建过程保留原厂二进制。

- [Claude Code 许可与预装条件](https://code.claude.com/docs/en/legal-and-compliance)
- [Cursor 服务条款](https://cursor.com/terms-of-service)

Linux amd64 用 `docker/runner-agent-addons.Dockerfile` 和完整 digest 引用。构建从官方 npm 锁定版本安装 Claude Code 2.1.336，从官方 Linux 发行归档安装固定 Cursor 并核验 SHA-256，再用临时 HOME 运行两者的版本检查。派生镜像继承基础镜像的入口、PTY 辅助程序、账号目录与缓存配置。

```bash
docker buildx build --platform linux/amd64 \
  --build-arg PUBLIC_RUNNER_IMAGE="$BASE_IMAGE_DIGEST" \
  --file docker/runner-agent-addons.Dockerfile \
  --tag "$AUTHORIZED_DERIVED_IMAGE" \
  --push .
```

配置时使用推送成功后核验的 digest。Docker 部署以发布 manifest 的 `runner` 为基础，通过 `CLAUDE_RUNNER_IMAGE` 或 `CURSOR_RUNNER_IMAGE` 指定对应的派生镜像。若这些 Agent 依赖默认 Runner 入口，也可将部署者自建镜像设为默认。AX 使用独立验证的 `ax-runner` 为基础；集群需要上述 Agent 时，通过 `AX_RUNNER_IMAGE` 使用 AX 对应的派生版本。

切换前验证所选 Agent 能经正常入口启动、授权和使用 PTY，同时确认账号目录和缓存可用。已有会话沿用其原镜像身份至生命周期结束。
