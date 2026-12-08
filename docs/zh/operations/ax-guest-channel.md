# 验证 AX 连通性

AX 使用独立的控制面和 Guest 连接。按[部署指南](./deploy)与[环境变量参考](./environment-variables)配置 AX 端点、TLS、镜像和 AteSpace。

先选择一个已授权的演练项目，通过任务历史分别检查各环节。

1. 控制面能用指定镜像准备或恢复远端沙箱。
2. 服务端能访问 Guest。任务能够暂存输入并确认目标版本。
3. 指定 Agent 能执行、回报结果并释放任务占用。
4. 获授权的用户可以连接原生会话、重连并关闭。
5. 完成后检查任务和会话记录，确认资源已释放或仍待对账。

## 配对会话灰度前核对工位池

从已批准发布的 [Substrate 组件流水线](https://github.com/linghaoSu/dev-agent/actions/workflows/ax-reference-component-set.yml)
的 `ax-reference-component-contract` 制品中下载 `ateom-gvisor.oci.json`。使用已有的 Kubernetes context，指定一个工位池。

```shell
bash scripts/verify-substrate-reference-runtime.sh \
  --worker-pool approved-context worker-namespace nominated-pool \
  ./ateom-gvisor.oci.json
```

命令以汇总计数报告结果。gVisor 工位池必须声明固定的镜像清单摘要，每个预期的 Pod 都必须就绪并实际运行该镜像。
运行时镜像 ID 可用镜像清单摘要或 OCI 配置摘要确认。此命令只读取 Kubernetes。
若现有路由可分配到多个工位池，请逐个核对，再走普通入口验证配对会话。

## 准备项目专用入口

使用已验证的路由器镜像摘要、平台 Envoy 路由器的 Deployment JSON，以及目标工位池。在路由器命名空间准备包含 `serving.pem`（服务端证书及私钥）和 `ca.pem`（客户端证书 CA）的 Secret。服务端证书应匹配应用连接时使用的主机名。

```shell
node scripts/ax-reference-preparer-router.mjs \
  --base atenet-router.json --image "$VERIFIED_ROUTER_DIGEST_REF" \
  --tls-secret reference-ingress-tls --client-uri spiffe://example.org/dev-agent \
  --worker-namespace test-workers --worker-pool reference-workers > preparer-ingress.json
```

命令输出独立的 Deployment 和 ClusterIP Service，使用 8444 端口提供认证 CONNECT 入口。NetworkPolicy 允许这组路由器 Pod 访问指定工位池的 TCP 443。部署前核对清单中的命名空间、工位池和证书身份。接入项目任务前，用合成 Guest 请求验证服务证书可用、缺少或使用错误证书时被拒绝，并复验现有读端和终端路由。

如果服务端在工位集群外，且需要使用私网节点端口，可加上 `--client-address 192.0.2.42` 并替换为服务端实际出口地址。清单会生成使用本地流量策略的 NodePort，Envoy 校验直接连接的来源地址和客户端证书。集群支持 NetworkPolicy 时，清单中的策略也会限制来源。选择有就绪路由实例的私网节点，接入项目前验证同一份服务证书从服务端地址可以连接，从其他地址会被拒绝。

在部署记录中保存精确镜像摘要和演练结果。实现和恢复细节见 [AX 运行时](../development/ax-runtime)。

## 项目引用工作区准备

设置 `AX_SUBSTRATE_ADDRESS` 指向只读 Substrate 入口，供服务端核对 Actor 和模板。
按入口要求设置对应的 `AX_SUBSTRATE_AUTHORITY`、`AX_SUBSTRATE_CA_FILE` 和
`AX_SUBSTRATE_TOKEN_FILE`。关闭 `TASK_CONTROL_ENABLED` 时也可以使用项目引用工作区。

在目标运行环境验证引用卷只读挂载和准备端身份后，将 `ax-project-reference.json` 和准备端客户端证书放在 Compose 宿主机的 `/opt/fe-agent/secrets/ax` 下。服务端可从只读目录 `/run/secrets/ax` 读取。已有的自定义挂载 `/run/dev-agent/ax-project-reference.json` 优先。填写 Substrate 返回的模板 UID、仓库锁文件相对路径和准备端路由，模板使用与 AX 部署一致的固定镜像摘要。

如果服务端在工位集群外，挂载绑定前从服务容器内验证私网地址和 TLS 主机名。

```json
{
  "template": { "name": "project-ref-v1-example", "uid": "11111111-1111-4111-8111-111111111111" },
  "lockPath": "pnpm-lock.yaml",
  "router": {
    "address": "preparer.example.org:8444",
    "authority": "preparer.example.org",
    "caFile": "/run/secrets/ax/project-reference/ca.pem",
    "certFile": "/run/secrets/ax/project-reference/client.pem",
    "keyFile": "/run/secrets/ax/project-reference/client.key"
  }
}
```

未挂载绑定文件时，AX 项目引用工作区准备保持禁用。
