# 接入外部 Substrate 控制面

Dev Agent 可通过 TLS 连接另一个集群的 Substrate Control。Server 需要能访问控制面，并持有指定 Atespace 的凭据，无需 Kubernetes 管理员权限。每份配置只连接一个控制面和一个 Atespace，同一部署的所有副本应使用相同配置。

## 升级到 Substrate v1.1.0

Dev Agent 的 Control 客户端按 [v1.1.0 发布协议](https://github.com/agent-substrate/substrate/releases/tag/v1.1.0) 校验，保留 v1.0.x 的生命周期请求格式。Worker 观测会在可用时区分同一个 Actor 的不同启动实例。升级 Dev Agent 不会改动外部集群。

1. 集群管理员先核对现有 Worker 的 DNS、出口网关和遥测路径。新版默认只放行 DNS 53 及到 `atenet-egress` 的 TCP 443、8443。自定义出口需先增加限定到目标和端口的 NetworkPolicy。核对 [凭据引用和网关配置](./substrate-egress)，凭据引用使用小写 `ate-secret://`，不得带查询、片段或相对路径。
2. 暂停接入新任务，等现有任务和交互会话结束。记录镜像摘要、配置和 WorkerPool，备份数据库。gVisor v6、v7 已停用，切换到 v9 后旧内存快照无法恢复。按[官方滚动升级手册](https://github.com/agent-substrate/substrate/blob/v1.1.0/docs/guides/upgrade.md)逐组件升级。共享命名空间保留现有身份、网络隔离和存储配置。
3. 确认两个阶段的 Worker 滚动均已完成，所有池的可用副本数与期望一致。再部署 Dev Agent，执行下方的只读预检，验证新任务的拉取、出口访问、回调和回收后恢复接单。

## 准备私有配置

使用[现有 Compose 部署](./deploy)，代码与 Server 镜像版本保持一致。先做只读预检。示例默认不开通项目，但**启动 Server 后会回收已记录的 Actor**，包括删除已结束的 Actor。数据库中仍有待处理的运行记录时，请保持原控制面和 Atespace。

在部署机上，从仓库根目录执行以下命令。把路径改成仓库和任务工作区以外的新目录。

```bash
export SUBSTRATE_CONFIG_DIR=/path/to/private/substrate
mkdir -m 700 "$SUBSTRATE_CONFIG_DIR" &&
  install -m 600 deploy/examples/substrate-external.json "$SUBSTRATE_CONFIG_DIR/config.json"
```

修改私有副本里的示例域名和 Atespace，将凭据放到同一目录。容器内的目录为 `/run/secrets/substrate`。

| 字段 | 填写方式 |
| --- | --- |
| `address` | Server 能连接的域名或 IP 加端口，例如 `gateway.example.invalid:443`。网关需支持 TLS 和 HTTP/2 gRPC。 |
| `authority` | 证书覆盖连接地址时可省略。通过 IP 或别名接入时，填 Control 证书覆盖的小写 DNS 名，不含协议、通配符、端口或路径。TLS SNI、证书名称校验和 gRPC 请求使用此名称，连接目标仍是 `address`。 |
| `atespace` | 已授权给 Server 的 Atespace。 |
| `caFile` | Control 私有根证书路径。使用默认信任链时可省略。 |
| `certFile`、`keyFile` | 成对挂载客户端证书和私钥。使用 Bearer 令牌时，可把这两项替换为 `"tokenFile": "/run/secrets/substrate/token"`。只填容器内绝对路径，勿粘贴凭据内容。 |

读取远端 WorkerPool 快照需同时提供 `caFile`、`certFile` 和 `keyFile`，通过同一地址和 TLS 名称走 HTTP/1.1 双向认证。使用令牌时只读取本地快照，详见 [WorkerPool 观测说明](../../operations/environment-variables#substrate-workerpool-observation)。

## 启动前预检

后续部署时，在环境或私有 `deploy/.env` 中保留 `SUBSTRATE_CONFIG_DIR`。覆盖文件只为 Server 增加只读挂载，不改变基础 Compose 文件和默认 Runner。

```bash
dev_agent_substrate() {
  docker compose --project-name dev-agent --env-file deploy/.env \
    -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml "$@"
}
dev_agent_substrate config --quiet &&
  dev_agent_substrate run --rm --no-deps -w /app/apps/server server \
    node --import tsx src/runtime/substrate/check-control.ts
```

如果 Server 运行在 Kubernetes 中，从密钥存储只读挂载同一目录，设置 `SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE=/run/secrets/substrate/config.json`。使用相同的 Server 镜像和网络策略，在 `/app/apps/server` 下运行上述 Node 命令。

看到 `Substrate Control GetActor completed.` 表示随机名称的查询完成，包括正常的查无此 Actor 响应。预检不会创建或回收资源。失败时依次检查挂载文件、TLS 名称、CA、HTTP/2 转发和 GetActor 权限。还需单独验证写权限与回调链路。

## 启用评审和回退

1. 将 `SUBSTRATE_ACTOR_JWT_ISSUER` 设为 HTTPS 签发方源地址。Server 需能访问并信任签发方的 `/openid/v1/jwks`，它与 Control 的 `caFile` 独立。Actor 通过出口网关携带对应的 JWT 访问 `review.reviewOrigin`。按[网关与出口说明](./substrate-egress)列出需放行的目标并检查签发方。不要把 Control 地址加入 Actor 出口白名单。
2. 选一个临时项目，按[评审配置](../../operations/environment-variables#substrate-review-trial)填写镜像摘要、Worker 标签和只读凭据引用，按需授予 Atespace 权限。按原有流程完成数据库迁移并等待运行中的任务结束后，在已有服务栈上执行 `dev_agent_substrate up -d --wait --no-deps server`。
3. 提交一次小型 MR 评审，核对项目、提交、结果回传和 Actor 回收。回退时先移除项目路由，保留控制面连接并重启 Server。确认租约和回收工作结束后，再移除覆盖文件或切换集群。
