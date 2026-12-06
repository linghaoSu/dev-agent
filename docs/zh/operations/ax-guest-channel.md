# 验证 AX 连通性

AX 使用独立的控制面和 Guest 连接。按[部署指南](./deploy)与[环境变量参考](./environment-variables)配置 AX 端点、TLS、镜像和 AteSpace。

先选择一个已授权的演练项目，通过任务历史分别检查各环节。

1. 控制面能用指定镜像准备或恢复远端沙箱。
2. 服务端能访问 Guest。任务能够暂存输入并确认目标版本。
3. 指定 Agent 能执行、回报结果并释放任务占用。
4. 获授权的用户可以连接原生会话、重连并关闭。
5. 完成后检查任务和会话记录，确认资源已释放或仍待对账。

## 准备项目专用入口

使用已验证的路由器镜像摘要、平台 Envoy 路由器的 Deployment JSON，以及目标工位池。在路由器命名空间准备包含 `serving.pem`（服务端证书及私钥）和 `ca.pem`（客户端证书 CA）的 Secret。服务端证书应匹配应用连接时使用的主机名。

```shell
node scripts/ax-reference-preparer-router.mjs \
  --base atenet-router.json --image "$VERIFIED_ROUTER_DIGEST_REF" \
  --tls-secret reference-ingress-tls --client-uri spiffe://example.org/dev-agent \
  --worker-namespace test-workers --worker-pool reference-workers > preparer-ingress.json
```

命令输出独立的 Deployment 和 ClusterIP Service，使用 8444 端口提供认证 CONNECT 入口。NetworkPolicy 允许这组路由器 Pod 访问指定工位池的 TCP 443。部署前核对清单中的命名空间、工位池和证书身份。接入项目任务前，用合成 Guest 请求验证服务证书可用、缺少或使用错误证书时被拒绝，并复验现有读端和终端路由。

在部署记录中保存精确镜像摘要和演练结果。实现和恢复细节见 [AX 运行时](../development/ax-runtime)。
