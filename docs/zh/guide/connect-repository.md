# 接入仓库（使用者）

让机器人能收到某个项目的事件，需要两件事：机器人是该项目的 **Developer** 成员，且项目上有指向 Dev Agent 的 **Webhook**。控制台可以一键完成，不需要改项目的 CI 配置。

## 前提

- 你对目标项目有 **Maintainer 或 Owner** 权限（GitLab 只允许这两级读写 Project Hook）。接入以你本人的 GitLab 身份执行，不用机器人 token。
- 部署已启用 GitLab OAuth 登录（标准部署都启用；如果控制台提示「当前部署为全开放模式」，接入功能不可用，请找管理员）。

## 在控制台一键接入

1. 打开控制台，用 GitLab 登录，进入 **项目 → 接入项目**。项目设置中的「GitLab 仓库接入」也使用同一搜索流程。
2. 输入项目名、命名空间或部分关键词。控制台输入后会搜索 GitLab，点击「加载更多」追加结果。也可以直接输入：
   - 完整路径 `group/project`
   - 项目 URL `https://gitlab.example.com/group/project`（仅当前实例）
   - 数字项目 ID `1234`
   - 含 `*` 的模式 `example-group/*`——`*` 匹配任意长度（含 `/`），不区分大小写。只列出你有 Maintainer / Owner 权限、未归档的项目，单次最多 100 个。
3. 结果表里每一行会显示当前状态：**已配置**、**部分配置**（列出缺什么：机器人权限 / Webhook / 某个事件 / SSL 校验 / Hook 被 GitLab 禁用）、**未配置**，或 **检测失败**（可单独重试）。勾选要接入的项目。翻页或更换关键词都会保留已选项目，「全选」仅针对本页可接入项。搜索和状态检测失败均可重试。
4. 点「接入所选仓库」，确认框里核对名称和数量后确认。机器人会对每个项目：
   - 把机器人账号加为 **Developer**（已有更高权限不降级，更低的直接成员关系提升到 Developer）；
   - 创建或修复 URL 为 `<PUBLIC_BASE_URL>/gitlab/webhook` 的 Webhook：事件固定为 Merge request、Issue、Comments、Pipeline，`PUBLIC_BASE_URL` 是 https 时开启 SSL 校验，并重新写入 webhook secret。不会删除项目上的其他 Hook，也不会重复创建。
5. 结果逐项目展示。失败项列出原因，可「仅重试失败项目」。重复接入是幂等的，已经是目标配置的项目会被跳过。

每个项目的接入都会写一条 `repo_connect` 审计记录（不含 secret）。

接入成功后，点该项目的「检查首评审」。「接入」页可核对机器人权限、Webhook、当前 Agent 凭证、可选审查视图及触发方式。确认接入已完成、凭证上次验证通过后，再点「前往 GitLab 合并请求」，在合并请求中评论 `/review`。凭证验证状态暂无法确认时，可以通过 **查看 GitLab 合并请求** 打开该项目的合并请求。确认没有可用凭证时，使用 **检查项目凭证** 进入项目设置。部分失败时，点「检查缺失项」，再用「检查并修复接入」重新检查该项目并确认重试。

「概览」中，首次评审的就绪清单默认展开。项目保留了成功回写到 GitLab 的评审时，清单默认收起，点击页头的 **就绪清单** 可再次查看。可在清单中复制机器人账号名。

::: tip 通配符只用于本次筛选
`*` 模式不会被保存。之后新建的仓库不会自动接入，需要再来一次。
:::

## 解除接入

在同一页面的「已接入的仓库」折叠区勾选项目，点「解除接入」。会删除指向本部署的 Webhook，并移除机器人的**直接**成员身份；从 group 继承来的权限不动，正在运行的任务不受影响。写 `repo_disconnect` 审计。

## 手动配置（备用）

没有控制台权限时也可以在 GitLab 里手动做，效果相同：

1. 项目 **Members** → 邀请机器人账号（使用本次部署配置的机器人账号）为 **Developer**。
2. 项目 **Settings → Webhooks** → 新建：
   - URL：`https://<host>/gitlab/webhook`
   - Secret token：与部署的 `GITLAB_WEBHOOK_SECRET` 一致（管理员知道）
   - 事件：**Merge request events**、**Issues events**、**Comments**、**Pipeline events**
   - 生产环境开启 SSL 校验
3. 受保护分支保持只允许 Maintainer 推送——机器人只往 MR 源分支和 Issue 分支写。

## 接入之后

- 在任意 MR 上把机器人请求为 Reviewer，几秒内应出现「任务已排队」评论。没有的话按下面排查。
- 如果这个项目要用 Codex / Claude 等 agent，还需要有可用的**凭证**。部署一般有系统级兜底凭证；想用自己的，见 [接入凭证](credentials.md)。

## 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 匹配结果为空 | 你在目标项目不是 Maintainer / Owner，或项目已归档 | 换个模式，或让有权限的人接入 |
| 接入失败 `bot_identity_mismatch` | 部署的机器人 token 与配置的机器人用户名不一致 | 管理员的事，把错误给他们 |
| 接入失败 `bot_identity_unavailable` | 机器人 token 失效或 GitLab 暂不可用 | 稍后重试；持续失败找管理员 |
| 状态一直是「部分配置 · hook_disabled」 | GitLab 因连续投递失败自动禁用了 Hook | 确认 GitLab 能访问部署。在项目 **Settings → Webhooks** 中打开该 Hook 并执行 **Test**，成功投递后可重新启用。 |
| 接入成功但请求 Reviewer 没反应 | 加的不是机器人账号 / 部署没运行 / 评论来自被忽略用户 | 让管理员按 [快速开始](getting-started.md) 逐条核对 |
