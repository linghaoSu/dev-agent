# 体验首次评审

你要给示例项目 `studio/atlas-ui` 做第一次代码评审。先看当前界面，再展开符合你情况的选项。这里的项目和凭证都是虚构的。练习不接收密钥，不会修改 GitLab，也不会计入首次评审。

## 找到项目

任务队列为空时，打开左侧的 **项目**。如果只是筛选后没有结果，清除筛选即可。

![从任务队列打开项目](../../design/console/in-place/start.webp)

::: details 我可以维护项目
在 **接入项目** 搜索完整路径。核对待接入仓库和权限，确认后系统会添加机器人并配置 Webhook。已接入的项目直接打开 **接入** 页。

![核对接入项目和权限](../../design/console/in-place/connect.webp)
:::

::: details 我找不到项目或没有维护权限
先核对 GitLab 站点和账号。仍无法接入时，把下面这段申请中的示例路径换成自己的，交给维护者。

```text
请帮我接入 studio/atlas-ui。我没有配置 Webhook 的维护权限，请核对机器人权限和事件投递。
```

不需要附带密钥或登录信息。等候期间可继续下方练习。
:::

## 首评前还缺什么

清单里有三项就绪。机器人和 Webhook 已经可用，默认 Agent 尚未找到可用凭证。

![缺少 Codex 凭证时点击检查项目凭证](../../design/console/in-place/missing.webp)

::: details 群组已经配置了凭证
查看 **项目设置 → 凭证** 中默认 Agent 的生效来源。如果已有通过验证的继承凭证，跳到下方的首评核对。不要重复添加个人凭证。
:::

::: details 需要我提供授权
从 **我的凭证** 或右上角个人菜单的 **凭证** 进入。GitLab 登录用于确认身份，模型授权由 Agent 使用。按所选 Agent 支持的方式操作。

![从个人菜单访问凭证](../../design/console/in-place/account.webp)

使用 Codex 时，可选择 **交互式登录**，在浏览器完成授权后回到终端验证。

![Codex 交互式登录入口](../../design/console/in-place/login.webp)

示例中的 AGY 使用 Gemini API Key。真实密钥只填在受信控制台的凭证表单中。

![AGY 凭证来源和可用方式](../../design/console/in-place/agy.webp)
:::

::: details 已显示「已验证可用」，项目却还在提示缺少凭证
验证只确认个人凭证可用。回到同一项目，找到对应 Agent，检查 **当前生效**。需要绑定时先核对项目和额度使用范围，**添加凭证** 选中后立即保存。

![在项目中选择凭证](../../design/console/in-place/binding.webp)

![检查当前生效的主凭证](../../design/console/in-place/bound.webp)
:::

## 核对首评结果

现在项目显示 **4/4**。你能据此判断评审已完成吗？

::: details 查看判断依据
4/4 表示已具备发起条件。实际操作时，在获准使用的草稿 MR 中评论 `/review`，会消耗模型额度并在 MR 中留下回复。回到任务队列核对项目、MR、提交和实际执行端，再确认同一份评审已回写 GitLab。

没有任务时先核对评论格式、机器人权限和 Webhook 投递，避免连续发送重复命令。已有任务时打开详情，查看执行状态和回写结果。

![项目就绪后前往 GitLab 合并请求](../../design/console/in-place/review.webp)
:::

准备好后回到原控制台，按[接入仓库](./connect-repository.md)或[接入凭证](./credentials.md)继续。
