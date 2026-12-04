# review-baseline fixtures

固定样例集，用于回放当前 review 提取逻辑（`extractReviewCommentsFromMessageWithFunnel`）的行为，
作为 issue #55（T0.2）解析漏斗指标与后续 S3/S4 JSON 提取迁移的回归基线。

每条样例包含两个文件：

- `NN-<name>.message.txt`：构造的 assistant 最终消息原文。
- `NN-<name>.expected.json`：对该消息调用当前提取函数得到的 `{ comments, funnel }` 快照。

## 漏斗口径（candidateBlocks / parsedBlocks）

`candidateBlocks` 只统计"看起来是一次 JSON 输出尝试"的片段，而不是整条消息本身：

- 若消息中存在 fenced ` ```json ` / ` ``` ` 代码块，则**只**把每个 fenced 块计为一个候选，
  周围的说明性文字不计入候选——agent 正常输出形态就是"文字 + fenced JSON"（见 prompts.ts），
  文字部分从来无意被当作 JSON 解析，把它算作候选会导致这种正常场景系统性地被判定为"解析丢失"。
- 若消息中没有任何 fenced 块，则判断整条消息 trim 后是否「看起来是一次顶层 JSON 输出尝试」，
  **不再要求匹配的结尾字符**（issue #67）。动机：无围栏顶层 JSON 在 token 中途被截断时（token
  预算耗尽、流被切断），旧口径记 candidateBlocks = 0，真实解析失败零留痕；而围栏内截断早已由
  tokenizer 的 `closed:false` 路径留痕（见 11）。legacy-skill-pack 的 `--emit ci-agent` profile 已把最终
  消息契约改为「单个裸 JSON 对象、无围栏」，裸 JSON 是 review 主路径，这一盲区从残余边界升级为
  主路径失败观测。`candidateBlocks` 是**观测指标**而非门禁（由解析结果算出，不在解析之前被查询），
  但两个分支的代价并不对称：
  - **对象**：以 `{` 开头即可。这是**严格增益**——新纳入的消息此前完全不可见，且只可能落进
    `failures`（完整的 `{...}` 本就以 `}` 结尾、旧口径已收），因此只会增加对应真实解析失败的漏斗
    差值，不可能让原本成功的提取变成失败。代价是精确性：恰好以 `{` 开头的散文会记一次幻影差值
    （1 候选 / 0 解析成功）。这一代价由单测钉住，而非仅在注释里断言。
  - **数组**：以 `[` 开头，且 `[` 之后首个非空白字符为 `{`、`"` 或 `]`（或后面什么都没有）。
    `]` 与「空余量」两种情形必须收：`[]` 是合法的「评审无发现」载荷，解析成功记 1/1，漏掉它会在
    **成功**的运行上悄悄压低 parsedBlocks（漏斗的成功分子）；裸 `[` 则是数组开头的最大截断
    （首个 token 就被切断），正是 #67 要观测的形态。
    这条启发式**不是纯放宽**，相对旧的「必须以 `]` 结尾」确实**收窄了 recall**：首元素为数字、
    布尔、null 或嵌套数组的合法数组（如 `[1,2,3]`）旧口径会收、现在不收。这是**已知且接受**的
    取舍——该形态在 `reviewCommentFromCandidate` 下产不出任何评论，此前也只是解析成 0 条评论，
    现在两个计数一起减一、漏斗**差值不变**（仍为 0），属不可观测的损失；换来的是把 markdown 链接
    `[查看详情](url)`、`[WARN] ...`、`[1] 参考` 这类以方括号开头的散文挡在指标之外
    （见 10-markdown-link-plain-text），那才是真正会误导人的假阳性。
- 纯文本、从未打算输出 JSON 的消息（如 05/06/10）：candidateBlocks = 0，不计入解析丢失。

`parsedBlocks` 是上述候选中真正 `JSON.parse` 成功的数量。因此 `candidateBlocks - parsedBlocks > 0`
现在的含义收窄为"确实存在一次像 JSON 的输出尝试但解析失败"，而不再包含"整条消息本身不是 JSON"
这种在正常输出形态下必然触发的假阳性。

## fenced 代码块提取（fence tokenizer）

`extractFencedJsonBlocks`（`json-extraction.ts`）不再用单个非贪婪正则一次性扫描全部 ``` 分隔符，
而是用一个顺序配对的 tokenizer：从左到右找每一对 ` ``` ` 开/闭标记，语言标注（如 `json`、
`typescript`）只属于它所在的那一对分隔符，绝不会被拉入相邻代码块的正文，也绝不会让一个块的闭合
```当作下一个块的开启```。语言标注非空且不是 `json`（大小写不敏感）的块会被整体跳过，既不产生
候选也不影响相邻块的正文边界。这修复了旧正则 `` /```(?:json)?\s*\n?(?<json>[\s\S]*?)```/gi ``
在混合 fence（如 json + typescript + json）时可能跨块吞噬导致 JSON 块被误并入/丢弃的问题
（见 09-mixed-fence-blocks）。

覆盖场景：

1. `01-pure-json` — 整条消息本身就是合法 JSON（无 fenced 块，走"整条消息候选"分支）。
2. `02-fenced-block` — 单个 fenced ```json 代码块，正文有额外说明文字（说明文字不计入候选，
   candidateBlocks = 1）。
3. `03-multiple-blocks` — 消息中出现多个 fenced JSON 块（candidateBlocks = 2，两块均解析成功）。
4. `04-bad-json` — fenced 块内 JSON 含尾随逗号等语法错误，解析应失败（candidateBlocks - parsedBlocks > 0，
   且候选数只统计 fenced 块本身，为 1）。
5. `05-no-json-plain-text` — 纯文本，没有任何 JSON，也没有 `{`/`[` 开头，candidateBlocks = 0，
   不应被算作解析丢失。
6. `06-chinese-refusal` — 中文拒绝/无法完成措辞的纯文本消息，同样 candidateBlocks = 0。
7. `07-top-level-array` — 整条消息是顶层 JSON 数组而非对象（无 fenced 块，trim 后以 `[` 开头，走
   "整条消息候选"分支）。
8. `08-comment-missing-body` — 结构化 JSON 中夹杂一条既无 body 也无 title 的评论，验证会被过滤掉。
9. `09-mixed-fence-blocks` — 消息含混合 fence：```json + 文字 + ```typescript + ```json。验证两个
   json 块都被正确、独立地提取（candidateBlocks = 2，均解析成功），中间的 typescript 块不产生候选
   也不污染相邻块的正文。
10. `10-markdown-link-plain-text` — 纯文本消息以 markdown 链接 `[查看详情](url)` 开头（trim 后以
    `[` 开头，但 `[` 之后首个字符是 CJK 文字而非 `{`/`"`/`]`），验证不会被误判为 JSON 候选
    （candidateBlocks = 0）。这是数组启发式的精确性下界，不可退化。
11. `11-unclosed-json-then-code` — ```json 代码块的合法 JSON 正文后没有闭合的裸 ` ``` `，直接被
    下一个带 info string 的 ` ```typescript ` 重新开启（reopen）打断。tokenizer 现在把这类未闭合
    fence 视为 best-effort 候选留痕（`closed:false`），而不是像早期实现那样整体丢弃、零留痕；此例中
    正文本身是完整合法 JSON，因此不仅留下痕迹，还能成功解析（candidateBlocks = 1，parsedBlocks = 1，
    评论被找回）。
12. `12-unfenced-json-truncated-mid-value` — 无围栏顶层 JSON 对象在字符串值中途被截断
    （`..."body":"未处理` 后戛然而止，没有闭合的 `"`/`}`）。issue #67 之前记 candidateBlocks = 0
    （零留痕）；放宽后记 candidateBlocks = 1、parsedBlocks = 0，漏斗差值 = 1，真实解析失败可见。
13. `13-unfenced-array-truncated` — 无围栏顶层 JSON 数组在中途被截断（以 `[{` 开头、无闭合 `]`）。
    验证数组启发式在"以 `{` 为首个元素字符"时仍认定为候选（candidateBlocks = 1，parsedBlocks = 0），
    与 10 的散文场景形成对照。

### issue #58（T1.2）新增：schema 校验 / 解析失败落库的差分基线

以下 14 条由 issue #58 补充，目的是把「加了 zod schema 校验和 parse_failure 落库之后，提取结果
**零 diff**」这一主张变成可执行证据，而不是口头承诺。每条的 `expected.json` 都是在**改动之前**
用当时的 `extractReviewCommentsFromMessageWithFunnel` 采样生成的，因此测试同时回放两个入口：
`...WithFunnel`（旧口径）与 `...WithDiagnostics`（新增校验的入口），两者都必须逐字段等于快照。
若哪天校验开始影响提取，第二组断言立刻变红。

14. `14-prose-then-fenced-json` — 真实形态的导出样本：说明性散文 + 单个 fenced ```json + 结尾提示。
15. `15-crlf-fenced` — 整条消息使用 CRLF 行尾（Windows 行尾的 transcript），验证 fence tokenizer
    的 CRLF 分支仍能识别语言标注后的换行。
16. `16-unicode-and-emoji` — 日文/韩文/希腊字母、emoji、书名号与箭头等非 ASCII 内容。
17. `17-extra-unknown-fields` — 顶层与评论级都带有未知额外字段（`schemaVersion`、`confidence`、
    `tags`、`metrics`）。schema 使用 `passthrough()`，因此**不得**因此判为失败。
18. `18-missing-category` — 评论缺少 `category`/`severity`。二者在现行提取里本就是可选的，schema
    只陈述现状而不收紧，因此这条**不产生** parse_failure，评论照常提取。
19. `19-wrong-types` — `changeSummary` 是数字、`category` 是数组、`line` 是字符串。这些是真正的
    shape 不符：记录 schema 失败，但 `body`/`title` 等有效字段仍照常提取。
20. `20-comments-not-array` — `comments` 写成了对象而非数组。
21. `21-findings-alias` — 使用 `change_summary`/`findings`/`message`/`file`/`new_line` 等全部别名。
    提取器读这些别名，因此 schema 也必须收，不能因「不是规范字段名」而判失败。
22. `22-nested-location` — 使用嵌套 `location: { path, line }` 而非评论级 `path`/`line`。
23. `23-empty-comments` — `comments: []` 的「评审无发现」载荷，干净解析、无失败记录。
24. `24-unfenced-single-line-object` — legacy-skill-pack `--emit ci-agent` profile 的裸单行 JSON 对象
    （无围栏），当前 review 主路径形态。
25. `25-multiple-blocks-one-bad` — 三个 fenced 块，中间一块有尾随逗号解析失败。验证坏块被记录
    （parseErrors = 1）的同时，另外两块照常解析、评论照常提取——「非阻塞」的核心断言。
26. `26-fenced-truncated-mid-array` — fenced ```json 在 comments 数组中途被 token 预算截断，
    既无闭合 `}` 也无闭合 fence。记录 parse 失败而不是静默丢弃。
27. `27-fenced-array-mixed-validity` — fenced 顶层数组，三条评论分别为：完整、仅 body、
    既无 body 也无 title。最后一条触发 schema 失败，前两条仍被提取。
28. `28-refusal-with-structured-marker` — 拒绝措辞 + 独立一行的裸 `{"result":"refused"}` 标记。
29. `29-fixed-with-structured-marker` — 已修复措辞 + fenced `{"result":"fixed"}` 标记。
30. `30-drifted-refusal-no-marker` — 措辞已漂移（不含 `拒绝修复`/`无法安全修复`）且**没有**结构化
    标记。这是 regex 单通道必然误判为 `fixed` 的形态，用来钉住 `detection=regex-fallback` 痕迹：
    误判本身无法靠正则消除，但必须**可观测**。

> 28-30 的动机（issue #58 复审）：`parseAgentTranscript` 会把任何能 JSON.parse 的 stdout 行
> 交给 `parseStdoutFrame` 当作 agent 事件处理，独立成行的 `{"result":"refused"}` 匹配不到任何
> 已知事件形态，于是变成 `raw` 条目而**不是** assistant 文本。因此只读「最终 assistant 消息」
> 会完全看不到 agent 被明确要求输出的那个标记；若此时拒绝措辞又发生漂移，正则回退就会把它
> 判成 `fixed`——正是 #58 要消灭的误分类。`structuredResultSource` 因此同时读取最终 assistant
> 消息**和**全部原始日志行。

## 抽样比对操作说明（S3/S4 每步后执行）

本对照集用于在 #47 的 S3/S4 提取逻辑迁移过程中，检测「无声质量下降」。每完成一步迁移后按下列步骤比对：

1. **自动回归**：`pnpm vitest run tests/review-baseline.test.ts`。该测试把每个 fixture 的 `input.md`
   回放至 `extractReviewCommentsFromMessageWithFunnel`，与 `expected.json` 逐字段 `toEqual`。
   任一条目不符即为回归，先判定是「预期的行为变更」还是「意外丢失」，前者需在同一 MR 内更新
   `expected.json` 并在 commit message 说明理由，后者必须修复代码而非改基线。
2. **漏斗差值抽查**：确认 `04-bad-json` 仍满足 `candidateBlocks - parsedBlocks > 0`（有损失被记录），
   且 `01-pure-json` 仍为 0 差值（无误报）。这两条是漏斗告警语义的上下边界，不可同时失效。
3. **真实样本抽样**（具备生产 task 导出权限后执行）：从近 2 周的评审 task 中随机抽 10-20 条，
   导出其 agent 最终输出与实际落到 MR 的评论，按迁移前后两个版本各跑一次提取，比对
   `comments` 条数与 `body`/`file`/`line` 字段。差异逐条人工确认；确认为退化的，补成本目录下的
   新 fixture 再修复。
4. **记录**：把每轮比对的结论（通过／发现的差异／新增 fixture 编号）写入对应迁移 MR 的描述，
   使 S3/S4 的每一步都有可追溯的质量证据。

> 第 3 步依赖 issue #55 要求的真实 MR 对照集，当前环境尚不具备导出权限（见文末说明），
> 因此现阶段仅第 1、2 步可执行。

## extractedComments 的语义边界（不改行为，仅澄清）

`funnel.extractedComments` 表示"本次从 assistant 消息中解析出的评论条数"，即
`extractReviewCommentsFromMessageWithFunnel` 返回的 `comments.length`。它**不代表**这些评论
最终成功写入 GitLab 讨论（discussion）的条数：`reporter.ts` 的 `writeReviewDiscussions` 对每条
评论调用 GitLab API 创建讨论时，若请求失败会被 catch 吞掉（并尝试一次不带 position 的重试，
仍失败则放弃该条评论），不会更新或反映到 `extractedComments` 里。换言之，`extractedComments`
衡量的是"解析阶段"的产出，GitLab 写入阶段的失败是一个独立的、当前未被此漏斗指标覆盖的丢失点。

：以上样例均为手工构造，未接入真实 GitLab MR 的线上任务导出数据
（当前环境没有生产 task 导出访问权限）。后续如具备真实 task 导出样本，应将其加入本目录并保留
构造样例作为边界场景补充，而不是替换。
