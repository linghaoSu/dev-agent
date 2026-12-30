# 接入外部 Substrate 控制面

Dev Agent 可通过 TLS 连接另一个集群的 Substrate Control。Server 需要能访问控制面，并持有指定 Atespace 的凭据，无需 Kubernetes 管理员权限。每份配置只连接一个控制面和一个 Atespace，同一部署的所有副本应使用相同配置。

## 升级到 Substrate v1.1.0

Dev Agent 的 Control 客户端按 [v1.1.0 发布协议](https://github.com/agent-substrate/substrate/releases/tag/v1.1.0) 校验，保留 v1.0.x 的生命周期请求格式。Worker 观测会在可用时区分同一个 Actor 的不同启动实例。升级 Dev Agent 不会改动外部集群。

1. 集群管理员先核对现有 Worker 的 DNS、出口网关和遥测路径。新版默认只放行 DNS 53 及到 `atenet-egress` 的 TCP 443、8443。自定义出口需先增加限定到目标和端口的 NetworkPolicy。核对 [凭据引用和网关配置](./substrate-egress)，凭据引用使用小写 `ate-secret://`，不得带查询、片段或相对路径。
2. 暂停接入新任务，等现有任务和交互会话结束。记录镜像摘要、配置和 WorkerPool，备份数据库。gVisor v6、v7 已停用，切换到 v9 后旧内存快照无法恢复。按[官方滚动升级手册](https://github.com/agent-substrate/substrate/blob/v1.1.0/docs/guides/upgrade.md)逐组件升级。共享命名空间保留现有身份、网络隔离和存储配置。
3. 确认两个阶段的 Worker 滚动均已完成，所有池的可用副本数与期望一致。再部署 Dev Agent，执行下方的只读预检，验证新任务的拉取、出口访问、回调和回收后恢复接单。

## 从官方发布版接入

使用[现有 Compose 部署](./deploy)，代码与 Server 镜像版本保持一致。先做只读预检。示例默认不开通项目，但**启动 Server 后会回收已记录的 Actor**，包括删除已结束的 Actor。数据库中仍有待处理的运行记录时，请保持原控制面和 Atespace。

在接收端运行 `bash deploy/release.sh check "$tag"`，脚本会汇总随服务部署的数据库中尚未释放的 Substrate 运行记录，包括任务结束后仍待处理的记录。回收完成前保留原 Control 地址和 Atespace。请用已保存的配置核对原地址，单靠运行记录无法确定控制面。

使用仓库和任务工作区以外的独立目录，将权限设为 0700。放入 `token` 或成对的 `client.crt` 与 `client.key`，使用私有 CA 时再放入 `ca.crt`。目录使用绝对路径，仅含英文字母、数字、斜杠、点、下划线或连字符。

在 `bash deploy/release.sh guide "$tag"` 中选择**已有 Substrate 集群**。输入 `control.example.invalid:443` 这类 DNS 地址时，引导会自动用该主机名校验证书。经网关访问且证书使用其他已批准的域名时，在同一行输入两个名称，例如 `gateway.example.invalid:443 control.example.invalid`。仅提供 IP 时，引导会提示填写已授权的 DNS 名，或明确按 IP 校验。保存前请核对通过验证的名称。TLS 校验失败会停止发现。

新连接会调用 [ListAtespaces](https://github.com/agent-substrate/substrate/blob/16a64bfcacc70d0c151d3a4be810fe87632f34a5/api/ateapi/v1/ateapi.proto#L2095-L2107) 请求两条记录，只有一条有效结果且没有续页时才带出名称。未授权、接口未实现或无法唯一确定时，直接填写已授权的 Atespace，无需扩大列举权限。输入 `connect` 后先核对 GetActor 权限再保存。已有连接会跳过发现步骤。

引导显示 Control 地址、Atespace 和只读挂载目录 `/run/secrets/substrate`。宿主机私有路径请在本机核对 `SUBSTRATE_CONFIG_DIR`。探测失败时，按提示排查后输入 `retry` 可在本轮引导中复用输入。新连接也可输入 `edit` 重新填写，保存前需再次输入 `connect`。已有连接重试时只复查。修改过 `deploy/.env` 后请重新运行引导。

若在保存 `config.json` 后中断，保留该文件，私下核对原 Control、Atespace 和凭据引用。按下文说明在 `deploy/.env` 中补齐匹配的 `SUBSTRATE_CONFIG_DIR` 和 `COMPOSE_FILE`，跳过安装样例文件的步骤，再运行 `bash deploy/release.sh check "$tag"`。若已启用覆盖文件但缺少 `config.json`，请从备份恢复原私有文件。

分步执行时，`init` 后先填好 GitLab 配置，再从仓库根目录传入 TLS 地址、获授权的 Atespace 和凭据目录。

```bash
bash deploy/release.sh connect gateway.example.invalid:443 dev-agent /path/to/private/substrate
bash deploy/release.sh targets
```

若证书覆盖其他名称，在 `connect` 末尾追加证书覆盖的 DNS 名。命令先用只读挂载执行 GetActor，成功后才创建 `config.json` 并在 `deploy/.env` 中启用覆盖文件。凭据只记录路径。已有连接或 Compose 覆盖配置时会停止，保留原配置。接入后默认不开通项目，`targets` 只列出 Control。配置评审路由与签发方后再运行一次，核对[网关目标](./substrate-egress)。上线前运行 `bash deploy/release.sh check "$tag"`。

## 手动配置连接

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

手动接入时，在私有 `deploy/.env` 中保留 `SUBSTRATE_CONFIG_DIR` 和 `COMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml` 供发布脚本使用。覆盖文件只为 Server 增加只读挂载，不改变基础 Compose 文件和默认 Runner。仅检查 Control 时可单独执行以下命令。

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

遇到 `PERMISSION_DENIED` 时核对 Atespace 和该范围内的授权。遇到 `UNAUTHENTICATED` 时核对挂载的身份凭据和有效期。遇到 `UNIMPLEMENTED` 时检查 gRPC 路由和 v1.1.0 协议兼容性。集群实际版本需另行核实。

## 进程身份与工作区归属

检出完成后，`/workspace` 中的文件归 `1000:1000` 所有。下表列出各进程在 Actor 容器内的实际身份。

| 角色 | UID:GID | 文件归属与主目录 |
| --- | --- | --- |
| Codex 评审、实施和交互会话 | `0:0` | 工作区新建文件可能归 root 所有。交互会话使用独立的持久主目录。 |
| AGY 常规评审 | `0:0` | 适配器为本次运行创建临时主目录。 |
| AGY 只读 Issue 规划 | `1000:1000` | 监督器准备只读检出目录，使用独立的临时主目录运行 AGY。 |
| AGY 交互会话 | `1000:1000` | 终端使用临时主目录。会话启动器的引导私钥归 root 所有。 |

Actor 模板决定挂载范围，出口策略决定可访问的目标。模型网关保管供应商凭据。安装依赖失败时，核对所选镜像中的工具和该 Actor 访问软件包仓库的出口规则。

## 启用评审和回退

Server 位于 Kubernetes 集群外时，请[从 Server 核对回调域名解析](./substrate-egress#callback-dns)。Server 和集群网关可通过同一 HTTPS 域名和端口访问不同的入口地址。

1. 将 `SUBSTRATE_ACTOR_JWT_ISSUER` 设为 HTTPS 签发方源地址。Server 需能访问并信任签发方的 `/openid/v1/jwks`，它与 Control 的 `caFile` 独立。Actor 通过出口网关携带对应的 JWT 访问 `review.reviewOrigin`。按[网关与出口说明](./substrate-egress)列出需放行的目标并检查签发方。不要把 Control 地址加入 Actor 出口白名单。
2. 选一个临时项目，按[评审配置](../../operations/environment-variables#substrate-review-trial)填写镜像摘要、Worker 标签和只读凭据引用，按需授予 Atespace 权限。执行 `bash deploy/release.sh check "$tag"` 后按[发布流程](./deploy)启动。手动接入且已迁移数据库的服务栈，可在任务结束后执行 `dev_agent_substrate up -d --wait --no-deps server` 单独重启 Server。
3. 提交一次小型 MR 评审，核对项目、提交、结果回传和 Actor 回收。回退时先移除项目路由，保留控制面连接并重启 Server。确认租约和回收工作结束后，再移除覆盖文件或切换集群。
