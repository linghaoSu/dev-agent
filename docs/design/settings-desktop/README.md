# 设置页与浏览器录制 · 桌面评审稿

本稿来自 Open Design 的 Dev Agent 项目，源文件为 `Settings---Desktop-Review.html`。下载 [单文件原型](https://github.com/linghaoSu/dev-agent/blob/main/docs/design/settings-desktop/console.html) 后用桌面浏览器打开。浅色和深色共用同一份合成数据。左下角可以切换页面、授权和异常场景，右上角切换主题。原型在当前文档里保存临时选择，刷新或重置即可还原。内嵌 SVG 和 24 秒 WebM 均为生成的示例，未使用真实业务截图。除主动复制合成值外，不调用外部服务、接口、登录会话和浏览器存储。

这是一份供评审的设计导出。代码基线为 `916b4c8cc`。部署级不设置参照 #1121 契约，录制参照 #1122 协作方案。原型不代表生产状态或批准结论。主导航、个人设置、项目概览、接入检查等已有页面沿用当前组件，原型里的跳出提示只标示交接位置。

## 建议评审顺序

打开导出的 `console.html` 后，将表中的片段加在文件地址末尾即可直达。也可直接操作左下角的演示选项。

| 打开 | 可操作的内容 |
| --- | --- |
| 项目 `#page=project` · 项目 Prompt `#page=project&open=prompt` · 画像 `#page=project&open=profile` | 展开一行并保存、取消、清除、恢复默认，检查未保存变更、读写权限和切换范围 |
| 群组 `#page=group&open=codexModel` · 评审 `#page=group&open=mode` · 忽略规则 `#page=group&open=ignore` | 当前路径及复制、上级来源、独立字段编辑、关停时机、继承与规则草稿预览 |
| 任务槽位 `#page=project&jump=skills` · 定位并预填 `#page=project&open=skills&slot=fix&skill=ui-lab:components` · 按需技能 `#page=project&open=skills&slot=extra` | 先看每项生效方法及来源，再选包、选技能或文本，区分继承、明确不绑定、自定义方法 |
| 目录 `#page=directory` · 接入 `#page=directory&jump=connection&open=search` | 选群组或项目、按绑定筛选、编号回退、手动搜索、可重试检测、扫描已接入和解除确认 |
| 系统管理 `#page=system` · 占用 `#page=system&jump=workers&detail=node-0` · 只读 `#page=system&role=viewer` · 版本 `#page=system&jump=version&case=conflict` | 对比 Runner、占用、共享估算，检查过期快照，展开镜像摘要和复制完整诊断 |
| 路由 `#page=system&open=route-codex` · 确认清除 `#page=system&open=clear` · 模型映射 `#page=system&open=mapping` | 选择「不设置」，检查多个候选凭证、取消还原、共享绑定阻断、部分失败和重新读取 |
| 录制 `#page=recording` · 仅截图 `#page=recording&case=noVideo` · 放大 `#page=recording&open=zoom` · 归档改名 `#page=recording&case=mismatch&open=overview` | 播放录像，在时间轴和操作列表定位，同一选择驱动大图、状态、时间和 URL。测试资源默认展开 |

## 状态和交互

- 来源来自有效设置、可见候选及本层保存值。没有证据时用「待确认」「未查询上层凭证」等状态。系统、群组及项目继承决策沿用服务端。切换页面和范围时重新读取，异步结果只更新原请求的用户和范围。
- 每个字段只有标题行能展开。名称、当前值、来源、方向标记固定列宽。控件以键盘进入，展开后聚焦第一项；Esc 或取消回到该行；有修改切换行时确认是否丢弃。表单保存失败保留输入。确有即时提交语义的分段按钮显示「选择即保存」。模态框初始聚焦取消，关闭恢复触发点。
- 原型桌面外壳沿用第四阶段色板和层级。主区域最大 1280 px，两侧留白 32 px，页面内目录 148 px，目录间距 28 px。内容区统一等宽。分节间 22 px，标题与卡片间 8 px，行高至少 48 px，行两侧各留 16 px。多列编辑器四周至少 16 px，弹窗内容与边缘间 20 px。
- 项目主页各标签使用项目概览的可用宽度，设置标签保留页内目录和间距。群组设置继续使用原型的独立居中外壳。
- 有文字的按钮最小高度 32 px、左右各 12 px、上下各 5 px，单图标 32 × 32 px，按钮间距至少 8 px。按钮在网格中纵向居中。危险、确认、禁用、加载态占位不变。文本换行不得拉伸侧边按钮。长镜像/ID 保持短前后缀，详情和复制保留原值，短状态不按字折行。
- 布局按桌面侧栏内的实际可用宽度调整。录制区较宽时左侧为播放器、时间轴和选中图，右侧为有序操作列表。可用空间不足时保持播放器、时间轴、选中图、步骤与测试资源顺序。无视频不画伪刻度，保留步骤序号、实际时刻、成功失败和每张图。测试资源显示数量、未清理数、名称、类别、已授权地址和创建/清理时刻。
- 预览只使用本任务已授权且已签收的文件。路径、归档摘要、UUID 不能彼此推断。能核对到唯一动作时切到「录制」并定位会话、步骤和截图；有清单但不匹配时只打开本次录制。不可用时说明「不可用或已过期」。没有相应权限不显示详情。原始日志原样保留，常规正文不再突出无法打开的文件路径。

详见 [现状审计和迁移清单](audit.md) 和 [复核矩阵](visual-matrix.md)。

## 项目环境变量

Open Design 的 Dev Agent 项目源文件为 `Project-Environment-Variables.html`。打开同目录导出的 `project-environment-variables.html`，在左下角切换新增、替换、删除、空列表、无权限和加密不可用。右上角切换主题。所有键名为合成示例，可自定义，不预置字段。原型不保留输入的变量值，请勿粘贴真实凭据。

沿用「项目 → 设置 → 全局 Prompt」分区及逐行编辑。仅本项目 Maintainer 及以上人员查看名称、添加、替换和删除，保存后只能看到名称和状态。旧值不会出现在列表、对话、输入框、成功提示或错误。空值需要主动选中，与删除分开处理。项目指令中 `$NAME` 和 `${NAME}` 是字面量，程序运行时按语言读取环境变量。注入后的值可由项目代码、MR 代码和容器命令读取，只可放入权限受限的测试用值。

首期仅向本项目原生 Codex MR 指派评审、/review 和更新重审提供变量，有无 Playwright 均适用。生产实现由服务端校验名称、保留名、数量与大小，错误提示不反射值。切换项目、失去权限或取消编辑应立即销毁值草稿，不能沿用另一项目的名称或先前的编辑状态。

### 测试环境出口白名单

Open Design 的 Dev Agent 项目源文件为 `Project-Test-Egress.html`。交互原型 `project-test-egress.html` 默认空列表，可切换只读、已配置、达到上限和深浅主题。增删仅影响页面合成数据，不发起网络请求。

### 项目成员兜底

[交互稿](https://github.com/linghaoSu/dev-agent/blob/main/docs/design/settings-desktop/project-contributions.html) 从 Open Design 的 Dev Agent 项目 `Project-Contributions-Desktop.html` 导出。先以 Bob 的身份添加凭证，再切换到 Chen 添加另一份。将主凭证设为额度耗尽，切回 Bob 移除生效的凭证，Chen 的凭证会接替。示例中主凭证所有者未配置个人兜底。各成员仅看到自己的兜底列表。切换主凭证控件仅用于展示位置。
