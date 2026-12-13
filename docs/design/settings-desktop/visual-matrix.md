# 桌面校验矩阵

所有关键帧都从 [Open Design 导出](https://github.com/linghaoSu/dev-agent/blob/main/docs/design/settings-desktop/console.html) 读取，仅使用合成数据。既有 GitHub Actions validate 启动的专用 Chromium 访问回环临时页，不加载外部资源或生产凭证。测试入口为 [settings-design-browser.test.ts](https://github.com/linghaoSu/dev-agent/blob/main/tests/settings-design-browser.test.ts)，证据存入现有 `console-visual-artifacts/settings-design/`。这些是设计截图及交互断言，产品实现需另行按相同路由、身份、主题和数据复核。第四阶段已批准的产品样本及群组四图按 [独立口径](../phase-four/visual-evidence.md) 保留，不以重绘后的稿重新解释历史数字。此次不新增窄屏用例；终端、运行过程、溯源不做像素对照。

| 样本前缀 | 重点检查 |
| --- | --- |
| project、prompt、profile、project-route、group、review、ignore | 单行展开，输入与说明同起点。取消焦点回原行。开关即时保存，关停后时机不可写。Prompt 清除和重试，画像原约束，规则添加/移除、继承和草稿预览。 |
| slot-matrix、skills、extra | 5 个任务槽位和按需技能。展示生效项和来源，切换技能包后重选技能。「沿用上层」与「通用方法」分开。原型示范一次改一项，真实保存和撤销均涵盖本层所有待提交更改，未编辑的槽位原样保留。 |
| slot-readonly、slot-prefill、slot-invalid、slot-empty、slot-conflict、slot-unknown | 详情入口一次定位，未保存预填、只读、续绑和无权限时的可用动作，来源未知不冒认。补充说明与自定义文本各限 8,192 字。 |
| directory、directory-projects、directory-bound、unselected | 分别查找项目与群组，保留编号、星标及已有绑定过滤。「查看已接入」仅展开并定位，再点「扫描已接入」才会发起查询。扫描时可以停止，保留当前会话已检查结果，再次操作从头扫描。 |
| system、worker、worker-stop、stale、private、readonly | Runner 可逐列比对，Worker 空闲、可用、未配置、快照过期、部分可见、确认终止和取消。无授权隐藏管理数据，缺凭据或不新鲜时禁止终止。 |
| routes、clear、mapping、audit、version | 单一展开入口。不设置先确认，取消原值与焦点不丢，共用 Copilot 和部分失败保留真实候选。复制在标题右侧，完整值与版本差异保留。 |
| busy、error | 写入中动作锁定，失败保留输入并就近显示错误。未登录、已失效、载入失败可通过原型左下选项查看。 |
| recording、recording-png、zoom、video、resource、unavailable、video-error、missing-shot | 会话切换、真实播放器、时间轴标记和有序步骤、当前大图、每张缩略图、放大返回焦点、资源记录、无视频列表、只有资源以及文件不可用。 |

双主题基础帧使用 `-light.png` 和 `-dark.png`，异常样本按测试中的 variants 列表另存浅色。常规宽度 1440 × 900，系统管理深色样本 1920 × 1080。读取同名 JSON 的视口、可见动作数、首个分区宽度和目标位置。断言表单只有一行展开、所有面板等宽、页面无横向溢出、目标在视口、按钮最小高度及左右内边距、同排间隔和边界留白、版本标题与复制按钮同轴。另测凭证、技能与录制的有状态操作。权限切换和负例的具体预期见 [迁移清单](audit.md)。

不可把原型交互视为实际后端写入。授权、专属解绑版本、迁移后旧 URL、浏览器历史和表单提交需由对应产品 PR 在相同桌面场景中独立验收。字体抗锯齿、当前时刻与示例记录不同须单列；不同数据、授权或截图滚动位置不得直接作为像素回归结论。

## 产品对照

在同次 Actions 的 `console-visual-artifacts/pixel-comparison/settings-desktop.json` 里，逐对记录原稿和 React 页面的路径、设计文件 SHA-256、视口与比较范围。延用已有 Chromium 和差异计算，原有第四阶段统计保持独立。

| 样本 | 可比较内容 |
| --- | --- |
| `fixture` | 同组 Runner、Worker、版本和项目目录样本，核对列、间距与操作。时间格式、附加信息和焦点框会影响差异面积。 |
| `layout` | 项目与群组的默认、模型、凭证、评审行和忽略规则。项目页头和群组样本经 Vite 载入全局样式，项目设置正文夹具加载组件样式。系统包括部署路由、指定群组的审查模式与时机、部署变量和全部凭证。权限、来源或数量有差异，像素差仅用于定位，逐项以控件可用性和排列为准。 |
| `component` | 画像、Prompt、技能及录制的真实组件使用控制台配色，没有原稿完整外壳，保留原尺寸配对图，不计算整屏百分比。录制在截图、放大和视频中均选中第三步，另外验证第二步和失效态。技能保存、撤销和移除失效项的补充帧见 `slot-bindings/scope-actions.png`、`slot-bindings/stale-notice-light.png` 和 `slot-bindings/stale-notice-dark.png`。 |

从技能包详情前往项目设置时，`skills/skills-binding-destination-desktop.json` 分别记录首次打开、浏览器后退和从「我的凭证」返回的坐标。三个路径都要求顶栏和侧栏留在原位、目标编辑器可见，焦点停在对应槽位。项目和群组的展开态通过已有分区导航取景，不使用截图工具将表单居中。

同尺寸页面的差异图以黄、红分别标识任意 RGB 通道绝对差大于 16 和 40 的像素，不设页面通过率。没有对应产品图、原稿缺失或尺寸不一会单独列出，不能算作已验证。报告仅覆盖桌面，不比较任务终端、运行过程和溯源。
