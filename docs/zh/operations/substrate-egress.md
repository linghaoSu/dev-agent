# 外部 Substrate 的网关与出口

## 按项目核对执行端

在部署机执行 `bash deploy/release.sh targets --routes`。命令只读取当前挂载的配置，按项目编号列出新任务的执行端，不显示仓库路径、凭据或私有出口。先记录输出，等待任务和会话结束，备份私有配置。修改后再次运行同一命令，在重启前对照两份结果。

- 主项目的 `review.initialReviewBackend` 可选 `docker` 或 `substrate`，省略时沿用原有的 Substrate 首评。它仅影响新分配和 `/review` 首评。更新评审由 `allowUpdatedReview` 单独控制。
- MR 和 Issue 的计划分别由 `allowMrFixPlan` 和 `allowIssuePlan` 开启原生路径。只有显式配置对应的 `approvedMrImplementation` 或 `approvedIssueImplementation` 镜像，批准后才由 Substrate 实施。新增只读项目不会继承写入权限。单草稿授权仍须同时匹配用户、分支和提交。
- 终端沿用来源任务的执行端。主项目的原生终端需要 `session`，附加项目还需要该项目自己的 `sessionImages` 和标准打包检出。禁用原生终端不会把其凭据或工作区转入 Docker。

配置通过后，重启 Server，分别触发一次授权范围内的任务。用 `GET /api/tasks/<id>?expectedBackend=docker` 或 `expectedBackend=substrate` 读取实际执行证据。缺少证据时先核对执行记录，勿据配置推断验收通过。

本页适用于已经运行 Substrate 的 Kubernetes 集群。先按[外部集群接入说明](./substrate-external)配好 Control 地址、Atespace 和只读凭据挂载，通过 Control 预检。要开通 MR 审查，还需在私有配置中填写[项目、镜像和回调源](../../operations/environment-variables#substrate-review-trial)，并配置 `SUBSTRATE_ACTOR_JWT_ISSUER`。

## 网关应放行哪些地址

使用[官方发布版](./deploy)且本机已有 Server 镜像时，执行 `bash deploy/release.sh targets` 离线列出目标。再运行 `bash deploy/release.sh check "$tag"` 核对实际镜像和 Control 连接。配置评审后还会检查代理设置与签发方密钥。两条命令都不会修改网关或防火墙。

变更评审回调域名前，先在内存副本中替换 HTTPS 回调源，预览与现有规则的差异。

```bash
bash deploy/release.sh targets --review-origin https://next.example.invalid
```

预览汇总主评审和附加评审路由数量，列出 Web 入口及网关规则的变化。它还会列出共用该回调的原生终端、单草稿计划与实施、私有追问和评审索引扫描。只有启用更新评审、使用直接检出并配置索引镜像的项目才涉及评审索引扫描。各角色的权限保持不变。

终端路由器、独立依赖扫描、视图差异和悬浮提示各自配置地址。预览会列出仍指向旧回调源的独立配置项。下线旧入口前，请逐项核对。

看到 `BLOCKED` 时，按原因处理。单草稿检出和评审索引扫描要求回调与 GitLab 使用不同主机名，单独更换端口无法满足要求。如果通用规则仍允许访问旧域名和端口，先从 `SUBSTRATE_EGRESS_ALLOWED_HOSTS` 移除过期授权再预览。此命令不会向目标发请求或写入策略。实际变更后请从集群网关复核私有 DNS、TLS、来源 IP 和签名回调。

以部署机上**当前生效的 Compose 文件和环境**运行下方命令。示例使用外部集群覆盖文件。已有专用覆盖文件时，保留原有组合、项目名、挂载和镜像版本。先使用包含预检命令的 Server 镜像。

```bash
check_review_network() {
  docker compose --project-name dev-agent --env-file deploy/.env \
    -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml \
    run --rm --no-deps -w /app/apps/server server \
    node --import tsx src/runtime/substrate/check-egress.ts "$@"
}
check_review_network --targets
```

`--targets` 离线读取配置，区分服务端目标、集群评审网关规则与浏览器预览。Docker 浏览器的代理及项目来源取自 `PLAYWRIGHT_BROWSER_POLICY`。输出含部署地址，仅供管理员核对防火墙。各项目和 Actor 仍按自身策略授权。会话、项目测试地址和按任务生成的策略另行授权。

| 连接方向 | 目的地及认证 | 来源 IP 应在哪里核对 |
| --- | --- | --- |
| Dev Agent Server → Substrate Control | `address` 的端口，TLS 上的 HTTP/2 gRPC。按需设置 `authority`。读取远程 WorkerPool 还要允许同端口 HTTP/1.1 与双向 TLS。 | 在 Control 入口核对 Server 直连或 NAT 后的地址。 |
| Server → 身份签发方 | HTTPS 读取 `/openid/v1/jwks`。Server 的 Node 信任链须包含签发方的根证书，Control 的 `caFile` 仅供 Control 使用。 | 在签发方核对 Server 出口。 |
| Server → Dev Agent Web | `targets --callback` 和接收端预检向 `review.reviewOrigin` 发起匿名 HTTPS 探测。 | 核对 [Server 路由](#callback-dns)和入口看到的来源地址。 |
| Actor → 集群出口网关 → Dev Agent Web | `review.reviewOrigin` 的精确 HTTPS 主机和端口。网关向该目标注入短期 Actor JWT。 | 在 Web 入口核对集群网关的出口或 SNAT 地址。 |
| Actor → 集群出口网关 → GitLab、依赖源 | 直接检出使用单独的项目只读凭据规则。包检出通过回调源获取代码。依赖源遵循对应模板的规则。 | 在各目标核对集群出口。 |
| Server → 模型服务 | 默认直连。对支持代理的模型上游，按现有网络要求指定 `SERVER_EGRESS_PROXY=socks5://relay.example.invalid:1080`。 | 使用代理时在模型服务核对代理出口，否则核对 Server 出口。 |

需要代理认证时把单行 `username:password` 放在专用私有文件，将 `SERVER_EGRESS_PROXY_AUTH_FILE` 指向容器内的只读文件。此代理不转发 Control、JWKS 或 Actor 回调。为集群设置固定出口时，在集群网络层设置 NAT，使用网关或目的端记录的实际源地址。不能从 `PUBLIC_BASE_URL` 推导。

## 配置回调与验证

1. 在集群出口网络解析回调域名，例如 `review.example.invalid`，并让网关信任该站点的 TLS 证书。配置 `reviewOrigin` 为 `https://review.example.invalid`，和 GitLab 分开。通过现有 Web 入口保留 `/internal/substrate/` 的完整路径和方法、Authorization、签名头和流式响应，沿用 Web 中按路径的大小与超时限制。禁止将这组请求重定向到交互登录页。
2. 保留 Dev Agent 生成的认证策略。基础审查 JWT 的受众为 `dev-agent-substrate-run-v1`，有效期 300 秒。单纯的 TLS 透传无法注入认证头。`SUBSTRATE_EGRESS_ALLOWED_HOSTS` 可留空。确需额外访问时仅填写明确的主机与端口，如 `packages.example.invalid:443`。该项给使用它的模板追加出站规则，不能用来指定出口 IP。不要在其中添加 Control、签发方或代理地址。
3. 在部署机运行 `check_review_network`。它检查审查规则、代理配置和认证文件，并使用服务端同一读钥逻辑获取非空 JWKS。此步骤不会创建 Actor、请求模型或访问项目仓库。它无法确认代理连通性、密钥能否验证真实令牌或集群回连是否成功。
4. **Server → Web 入口**。启用评审后执行 `bash deploy/release.sh targets --callback`（或 `check_review_network --callback`）。命令只发一次匿名 HTTPS 请求，五秒超时，不跟随重定向。解析失败时核对私有 DNS，TLS 报错时核对证书域名和信任链，超时后核对 Server 到入口的路由和来源限制。Control TLS 和签发方 JWKS 单独核验。已配置评审时，[接收端预检](./deploy#在隔离接收端演练新主机迁移)（`--receiver`）要求 Server 的这项探测通过。若网络策略隔离 Server，接收端应保持阻断，由网络管理员核对该路径。Actor 回调成功不能替代这项检查。
5. **Actor → 集群出口网关 → Web 入口**。在网关核对 DNS 和证书信任，在入口确认实际网关来源 IP。Server 直连超时时，这条路径仍可能正常。需要匿名核对时，使用获准经过同一网关且不注入认证头的隔离测试环境，保留正式评审认证策略。请把示例替换为已配置的 HTTPS 主机和端口。

```bash
curl -q --max-time 10 --silent --show-error --output /dev/null --write-out '%{http_code} %{content_type}\n' \
  https://review.example.invalid/internal/substrate/run/input
```

两条路径的匿名请求都预期返回非 HTML 的 401，只能证明匿名请求被拒绝。重定向或 HTML 需检查入口路由，404 时核对路径和评审配置，403 时核对访问策略。最后使用正常网关认证，在合成 Draft MR 执行 `/review --agent codex`，核对实际执行端、提交、签名回调、结果回执和 Actor 回收记录。用相同样例在 Docker 侧复核。浏览器回放和静态检查分别记录。

## 集群外 Server 的回调域名解析 {#callback-dns}

若 Actor 签名回调成功而 Server 超时，先对照一次性 Server 容器解析出的地址和入口 Service 的 `spec.clusterIP`。沿用 `check_review_network` 的 Compose 文件组合，把示例域名替换为 `review.reviewOrigin` 中的主机名。解析结果仅供内部核对。

```bash
docker compose --project-name dev-agent --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml \
  run --rm --no-deps --pull never server node -e \
  'require("node:dns/promises").lookup("review.example.invalid", { all: true }).then(console.log)'
```

Kubernetes 的 `ClusterIP` 通常只在集群内可达。将它写入 `extra_hosts` 只能解决名称解析，无法建立路由。Server 无法访问时，可使用分视 DNS。保留集群网关当前可用的解析结果，让 Server 将同一域名解析到获准访问且通往同一 Web 服务的入口。检查是否有过期的 `extra_hosts` 映射覆盖 DNS。

保持 `review.reviewOrigin` 不变，无需更改模型代理或扩大 Actor 权限。核对原 HTTPS 端口、证书域名和信任链，以及入口是否允许 Server 的实际来源地址。

手动使用 Compose 时，可用以下私有覆盖文件试验。替换域名和可达的入口地址，将该文件放在 `check_review_network` 的 `-f` 列表末尾，再运行 `check_review_network --callback`。

```yaml
services:
  server:
    extra_hosts:
      - "review.example.invalid=192.0.2.10"
```

试验只验证候选路由。安装引导不支持自定义覆盖文件。切换前，用接收端实际配置重新执行 `bash deploy/release.sh targets --callback`，并确保 `bash deploy/release.sh check "$tag" --receiver` 完整通过。
