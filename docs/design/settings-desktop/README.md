# 设置页与浏览器录制 · 桌面评审稿

本稿来自 Open Design 的 Dev Agent 项目，源文件为 `Settings---Desktop-Review.html`。下载 [单文件原型](console.html) 后用桌面浏览器打开。浅色和深色共用同一份合成数据。左下角可以切换页面、授权和异常场景，右上角切换主题。原型在当前文档里保存临时选择，刷新或重置即可还原。内嵌 SVG 和 24 秒 WebM 均为生成的示例，未使用真实业务截图。除主动复制合成值外，不调用外部服务、接口、登录会话和浏览器存储。

这是一份供评审的设计导出。代码基线为 `916b4c8cc`。部署级不设置参照 #1121 契约，录制参照 #1122 协作方案。原型不代表生产状态或批准结论。主导航、个人设置、项目概览、接入检查等已有页面沿用当前组件，原型里的跳出提示只标示交接位置。

## 建议评审顺序

| 打开 | 可操作的内容 |
| --- | --- |
| [项目](console.html#page=project) · [项目 Prompt](console.html#page=project&open=prompt) · [画像](console.html#page=project&open=profile) | 展开一行并保存、取消、清除、恢复默认，检查未保存变更、读写权限和切换范围 |
| [群组](console.html#page=group&open=codexModel) · [评审](console.html#page=group&open=mode) · [忽略规则](console.html#page=group&open=ignore) | 当前路径及复制、上级来源、独立字段编辑、关停时机、继承与规则草稿预览 |
| [任务槽位](console.html#page=project&jump=skills) · [定位并预填](console.html#page=project&open=skills&slot=fix&skill=ui-lab:components) · [按需技能](console.html#page=project&open=skills&slot=extra) | 先看每项生效方法及来源，再选包、选技能或文本，区分继承、明确不绑定、自定义方法 |
| [目录](console.html#page=directory) · [接入](console.html#page=directory&jump=connection&open=search) | 选群组或项目、按绑定筛选、编号回退、手动搜索、可重试检测、扫描已接入和解除确认 |
| [系统管理](console.html#page=system) · [占用](console.html#page=system&jump=workers&detail=node-0) · [只读](console.html#page=system&role=viewer) · [版本](console.html#page=system&jump=version&case=conflict) | 对比 Runner、占用、共享估算，检查过期快照，展开镜像摘要和复制完整诊断 |
| [路由](console.html#page=system&open=route-codex) · [确认清除](console.html#page=system&open=clear) · [模型映射](console.html#page=system&open=mapping) | 选择「不设置」，检查多个候选凭证、取消还原、共享绑定阻断、部分失败和重新读取 |
| [录制](console.html#page=recording) · [仅截图](console.html#page=recording&case=noVideo) · [放大](console.html#page=recording&open=zoom) · [归档改名](console.html#page=recording&case=mismatch&open=overview) | 播放录像，在时间轴和操作列表定位，同一选择驱动大图、状态、时间和 URL。测试资源默认展开 |

## 状态和交互

- 来源来自有效设置、可见候选及本层保存值。没有证据时用「待确认」「未查询上层凭证」等状态。系统、群组及项目继承决策沿用服务端。切换页面和范围时重新读取，异步结果只更新原请求的用户和范围。
- 每个字段只有标题行能展开。名称、当前值、来源、方向标记固定列宽。控件以键盘进入，展开后聚焦第一项；Esc 或取消回到该行；有修改切换行时确认是否丢弃。表单保存失败保留输入。确有即时提交语义的分段按钮显示「选择即保存」。模态框初始聚焦取消，关闭恢复触发点。
- 桌面外壳沿用第四阶段色板和层级。主区域最大 1280 px，两侧留白 32 px，页面内目录 148 px，目录间距 28 px。内容区统一等宽。分节间 22 px，标题与卡片间 8 px，行高至少 48 px，行两侧各留 16 px。多列编辑器四周至少 16 px，弹窗内容与边缘间 20 px。
- 有文字的按钮最小高度 32 px、左右各 12 px、上下各 5 px，单图标 32 × 32 px，按钮间距至少 8 px。按钮在网格中纵向居中。危险、确认、禁用、加载态占位不变。文本换行不得拉伸侧边按钮。长镜像/ID 保持短前后缀，详情和复制保留原值，短状态不按字折行。
- 布局按桌面侧栏内的实际可用宽度调整。录制区较宽时左侧为播放器、时间轴和选中图，右侧为有序操作列表。可用空间不足时保持播放器、时间轴、选中图、步骤与测试资源顺序。无视频不画伪刻度，保留步骤序号、实际时刻、成功失败和每张图。测试资源显示数量、未清理数、名称、类别、已授权地址和创建/清理时刻。
- 预览只使用本任务已授权且已签收的文件。路径、归档摘要、UUID 不能彼此推断。能核对到唯一动作时切到「录制」并定位会话、步骤和截图；有清单但不匹配时只打开本次录制。不可用时说明「不可用或已过期」。没有相应权限不显示详情。原始日志原样保留，常规正文不再突出无法打开的文件路径。

详见 [现状审计和迁移清单](audit.md) 和 [复核矩阵](visual-matrix.md)。
