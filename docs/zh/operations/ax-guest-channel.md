# 验证 AX 连通性

AX 使用独立的控制面和 Guest 连接。按[部署指南](./deploy)与[环境变量参考](./environment-variables)配置 AX 端点、TLS、镜像和 AteSpace。

先选择一个已授权的演练项目，通过任务历史分别检查各环节。

1. 控制面能用指定镜像准备或恢复远端沙箱。
2. 服务端能访问 Guest。任务能够暂存输入并确认目标版本。
3. 指定 Agent 能执行、回报结果并释放任务占用。
4. 获授权的用户可以连接原生会话、重连并关闭。
5. 完成后检查任务和会话记录，确认资源已释放或仍待对账。

在部署记录中保存精确镜像摘要和演练结果。实现和恢复细节见 [AX 运行时](../development/ax-runtime)。

## 项目引用工作区准备

在目标运行环境验证引用卷只读挂载和准备端身份校验后，将运维维护的绑定文件以只读方式挂载到服务端的 `/run/dev-agent/ax-project-reference.json`。填写 Substrate 返回的模板 UID、仓库锁文件相对路径和准备端路由。模板使用与 AX 部署一致的固定镜像摘要。准备端通过 TLS CONNECT 接入，并拒绝未提供获准服务身份的客户端。

```json
{
  "template": { "name": "project-ref-v1-example", "uid": "11111111-1111-4111-8111-111111111111" },
  "lockPath": "pnpm-lock.yaml",
  "router": {
    "address": "preparer.example.org:8444",
    "authority": "preparer.example.org",
    "caFile": "/run/certs/ca.pem",
    "certFile": "/run/certs/client.pem",
    "keyFile": "/run/certs/client.key"
  }
}
```

未挂载绑定文件时，AX 项目引用工作区准备保持禁用。
