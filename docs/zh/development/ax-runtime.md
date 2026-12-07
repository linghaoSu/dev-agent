# AX 运行时

AX 在远端准备工作区并执行 Agent 进程。服务端选择后端，通过 AX 客户端与 Guest 接口发送命令，并记录执行标识供恢复使用。Docker 同样是受支持的后端。

## 接入点

- `packages/runner/src/ax/` 包含协议定义、客户端、执行适配和交互传输。
- `apps/server/src/runtime/ax/execution/` 管理执行检查点，并为每次运行打包私有技能文件、固定制品和提问上下文。沙箱命令、固定提交校验、请求类型、Agent 输入暂存与工作区写者归属位于 `apps/server/src/runtime/ax/workspace/`。
- `apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts` 参与管理凭证占用。用户会话和任务各自管理生命周期与清理。

## 工作区与执行标识

保留的开发工作区、审查用只读快照和任务的暂存目录有不同的写入和回收规则。使用固定提交工作区提供 Agent 输入前，先核对所选仓库及实际检出的版本。恢复暂存输入时，核对本次准备记录和任务所有者。

请求响应丢失后，远端操作可能仍在执行，也可能已经结束。恢复时读取已保存的执行标识或回执，确认结果仍属于当前领取记录后再使用。确认所有者结束后再释放对应占用。

AX 预热可能在 Agent 启动前占用工位。任务没有执行记录、已准备的工作区、活跃会话或外部工作区，且 AX 报告失败或正在回收时，空闲沙箱扫描会提前回收。收到 AX 已移除沙箱的确认后才清除路由，便于继续重试未完成的回收。

## 路由与会话

参见[环境变量](../operations/environment-variables)中的 `RUNNER_BACKEND` 和 `RUNNER_AX_PROJECTS`。功能进度见[路线图](../roadmap)。交互改动应分别核验登录、首次连接、WebSocket 重连、终端尺寸变化、关闭和到期行为。控制面重启和远端沙箱丢失的恢复结果不同。
