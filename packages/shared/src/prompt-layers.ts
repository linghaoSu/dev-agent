/**
 * The four layers of a task's system prompt (slot-prompt-preview-plan §0, §2.3).
 *
 * - **contract** — permissions, output format, result prefixes, workspace
 *   rules, the contract-precedence close. Only the shell writes it.
 * - **context** — facts injected at run time: project / MR / issue metadata,
 *   comments, pipeline failures, the user's own instruction, runner env. No
 *   one can edit it; GitLab and the runner decide it.
 * - **methodology** — the slot's generic methodology, or the skill / text a
 *   slot binding puts in its place (project > group > system).
 * - **skill-index** — name + description + file of every skill in the loaded
 *   packages. Decided indirectly by slot skills and on-demand skills.
 *
 * Every block id `apps/server/src/prompts.ts` tracks has an entry here
 * (guarded by tests/prompt-segments.test.ts), so the console can label and
 * colour any prompt — a preview or a task that ran — from one table.
 */
export type PromptLayer = "contract" | "context" | "methodology" | "skill-index";

export interface PromptBlockMeta {
  layer: PromptLayer;
  /** Console name of the block. */
  label: string;
  /** One sentence on what the block says, in the console's words. */
  summary: string;
  /** For a conditional block: when it is injected. */
  condition?: string;
  /** The block whose text contains this one (it is tracked nested inside it). */
  parent?: string;
  /** The text a slot binding writes: the only part of a prompt a user edits. */
  editable?: true;
}

export const PROMPT_LAYER_LABELS: Readonly<Record<PromptLayer, string>> = {
  contract: "契约",
  context: "上下文",
  methodology: "方法论",
  "skill-index": "技能索引",
};

export const PROMPT_BLOCKS: Readonly<Record<string, PromptBlockMeta>> = {
  header: {
    layer: "contract",
    label: "提示头部",
    summary: "身份与子代理授权；推送权限由 CI Agent 按任务授予（评审与计划只读，修复只能按本任务允许的方式提交并推送），技能不能放宽",
  },
  "evidence-budget": {
    layer: "contract",
    label: "上下文预算",
    summary: "按需取证、先概览后深入，避免重复读取代码",
    parent: "header",
  },
  "runtime-validation-contract": {
    layer: "contract",
    label: "运行时验证契约",
    summary: "运行验证（启动项目、联调环境、浏览器）何时可选、何时必须，以及证据的上报格式",
    parent: "header",
  },
  "browser-tool-contract": {
    layer: "contract",
    label: "浏览器工具契约",
    summary: "任务浏览器的命令与制品格式",
    condition: "任务启用了浏览器时",
    parent: "header",
  },
  "browser-environment": {
    layer: "context",
    label: "浏览器环境变量",
    summary: "部署提供的浏览器栈地址（不含密钥）",
    condition: "任务启用了浏览器且有可用环境变量时",
    parent: "header",
  },
  "integration-environment": {
    layer: "context",
    label: "联调参数",
    summary: "联调前缀下的非密钥参数；密钥只列名字",
    condition: "运行环境里有联调前缀变量时",
    parent: "header",
  },
  // Retired design-source block. Keep the label for saved task provenance.
  "artifact-workspace": {
    layer: "context",
    label: "制品源清单",
    summary: "只读挂载的设计稿等制品及其清单路径",
    condition: "任务挂载了制品源时",
    parent: "header",
  },
  "task-metadata": {
    layer: "context",
    label: "项目与 MR / Issue 元信息",
    summary: "项目路径与 ID、MR / Issue 编号与标题、分支、Head SHA，运行时注入",
    parent: "header",
  },
  "runtime-warnings": {
    layer: "context",
    label: "运行时警告",
    summary: "准备任务时遇到的问题（如制品不可用）",
    condition: "准备任务时有警告时",
    parent: "header",
  },
  "skill-prompt": {
    layer: "skill-index",
    label: "技能索引",
    summary: "已加载技能包里全部技能的名称、说明与文件路径；agent 需要时自己读取全文（没有技能时为空）",
  },
  "final-output-instructions": {
    layer: "contract",
    label: "输出语言约定",
    summary: "最终回答和面向人的 JSON 文本所用语言",
    condition: "设置了输出语言偏好时",
  },
  "runner-context-reuse": {
    layer: "context",
    label: "上下文复用",
    summary: "复用上一轮计划 / 修复留下的上下文包",
    condition: "复用了上一轮的运行上下文时",
  },
  "task-statement": {
    layer: "contract",
    label: "任务说明",
    summary: "这一类任务做什么、能不能改文件、提交与推送由谁完成",
  },
  "user-instruction": {
    layer: "context",
    label: "用户指令",
    summary: "触发任务时用户写下的内容（/fix 指令、/batch 条目、/review 审查重点、评审建议、维护者反馈、会话消息），原样注入",
  },
  "incremental-review": {
    layer: "context",
    label: "增量重审范围",
    summary: "只审上次审查之后改动的行与它们的直接调用方，并带上上一轮的发现",
    condition: "源分支更新后重评且满足增量重审条件时",
  },
  "review-auto-resolve": {
    layer: "context",
    label: "待验证的评审讨论",
    summary: "bot 之前提出、仍未 resolve 的评审讨论（含回复）；agent 逐条在当前代码上验证，确认已修复且无人表示不修的才列入 resolvedDiscussions",
    condition: "源分支更新后重评、开启了评审讨论自动 resolve 且存在未 resolve 的 bot 评审讨论时",
  },
  "workspace-ready": {
    layer: "contract",
    label: "工作区就绪说明",
    summary: "直接评审已准备好的检出：不另建 worktree、不重新克隆、不切换分支或 ref",
  },
  "routed-skill": {
    layer: "methodology",
    label: "槽位技能 / 方法论说明",
    summary: "槽位绑定的技能或文本接管方法论的说明；它替换通用方法，位置不变",
  },
  "slot-text": {
    layer: "methodology",
    label: "槽位文本",
    summary: "槽位绑定的自定义文本，或技能的补充说明，原样插入",
    parent: "routed-skill",
    editable: true,
  },
  "slot-skill-adaptation": {
    layer: "contract",
    label: "技能适配说明",
    summary: "通用技能在 CI Agent 里要跳过的步骤（建 worktree、发评论、自定义输出格式等）；与本提示词冲突时以本提示词为准",
    parent: "routed-skill",
  },
  "upstream-notice": {
    layer: "context",
    label: "上游须知",
    summary: "本项目依赖的上游接口已发布的变更须知（上游维护者确认过的迁移说明），本次改动触及相关接口或升级了该依赖时注入，上限 800 token",
    condition: "评审 / 修复任务触及上游须知里的接口，或升级了对应依赖时",
  },
  "upstream-impact": {
    layer: "context",
    label: "上游影响",
    summary: "本 MR 改动的 proto 接口里被下游使用的部分：变化类别、生效时机与受影响的下游数量（只写数量，不写项目名）",
    condition: "评审任务改动了本项目接口根下的 .proto，且有下游受影响时",
  },
  "project-prompt": {
    layer: "context",
    label: "项目全局提示词",
    summary: "项目维护者为该项目自动化任务设置的通用指令",
    condition: "项目配置了全局提示词时",
  },
  "project-profile": {
    layer: "context",
    label: "项目画像",
    summary: "维护者确认生效的本项目评审偏好，按本次改动路径挑选，有 token 上限；规则只从 CI Agent 数据库读取，不改变输出格式与权限",
    condition: "项目有命中本次改动路径的生效规则时",
  },
  "review-methodology": {
    layer: "methodology",
    label: "通用评审方法",
    summary: "内置的评审方法；槽位绑定技能或文本时被替换",
  },
  "fix-methodology": {
    layer: "methodology",
    label: "通用修复方法",
    summary: "内置的修复 / 实施方法；槽位绑定技能或文本时被替换",
  },
  "plan-methodology": {
    layer: "methodology",
    label: "通用计划方法",
    summary: "内置的计划方法；槽位绑定技能或文本时被替换",
  },
  "integration-validation-instructions": {
    layer: "contract",
    label: "联调验证说明",
    summary: "--integration / --no-integration 与联调参数决定的联调验证要求",
    condition: "按 --integration / --no-integration / 联调参数选择分支",
  },
  "merge-request-context": {
    layer: "context",
    label: "MR 上下文",
    summary: "MR 评论与讨论快照，运行时由 GitLab 注入",
  },
  "issue-context": {
    layer: "context",
    label: "Issue 上下文",
    summary: "Issue 描述、标签与评论快照，运行时由 GitLab 注入",
  },
  "change-notice": {
    layer: "contract",
    label: "变更须知说明",
    summary: "变更须知任务读 change-notice-input.json（合入 MR 的说明与被下游使用的接口变化，只有数量、不含下游项目名），为每个变化写线上协议与客户端升级两段说明；最终回答是固定形状的 JSON",
    condition: "变更须知（PROFILE_CHANGE_NOTICE）任务",
  },
  "profile-harvest": {
    layer: "contract",
    label: "画像收集说明",
    summary: "画像收集任务读 harvest-input.json，提炼可推广的项目约定或给已有规则补证据，判定回复立场；最终回答是固定形状的候选 JSON，证据只能引用输入里的键，最多 15 条",
    condition: "画像收集（PROFILE_HARVEST）任务",
  },
  "review-comment-instructions": {
    layer: "contract",
    label: "评审评论规范",
    summary: "评审结果按 CI Agent 的评审 JSON 输出，由 CI Agent 发布评论；评论正文写明触发场景、后果、影响面与修复方向，已讨论或已决定不修的问题不重复提",
  },
  "commitlint-commit-instructions": {
    layer: "contract",
    label: "提交信息规范",
    summary: "提交信息遵循 commitlint / Conventional Commits，保留 CI Agent 的 Co-authored-by trailer，不加其他 AI 署名",
  },
  "result-contract": {
    layer: "contract",
    label: "结果契约",
    summary: "最终回答以 `已修复:` / `拒绝修复:` / `无法安全修复:`（rebase 为 `已完成 rebase:` / `无法安全 rebase:`）开头，CI Agent 据此判定结果并回帖",
  },
  "mr-fix-plan-trigger-context": {
    layer: "context",
    label: "MR 修复计划触发上下文",
    summary: "触发这次计划的 /fix、/batch、评审建议或自动修复来源",
  },
  "auto-fix-trigger-context": {
    layer: "context",
    label: "自动修复触发上下文",
    summary: "触发自动修复的评论与流水线失败摘要",
  },
  "ci-commits-trigger-context": {
    layer: "context",
    label: "提交整理触发上下文",
    summary: "源分支、目标提交、变基选项与整理要求",
  },
  "ci-rebase-trigger-context": {
    layer: "context",
    label: "CI Rebase 触发上下文",
    summary: "rebase 的源分支、目标分支与触发人",
  },
  "approved-plan": {
    layer: "context",
    label: "已批准计划",
    summary: "已批准计划的制品、哈希与批注链接",
  },
  "issue-automation": {
    layer: "context",
    label: "Issue 自动化",
    summary: "触发直接实施的标签与操作人",
  },
  "issue-plan-subagent-completion-instructions": {
    layer: "contract",
    label: "计划子代理收尾说明",
    summary: "启用子 agent 时必须等全部完成并合并结果，再输出完整计划",
  },
  "contract-precedence": {
    layer: "contract",
    label: "契约优先声明",
    summary: "以上契约与技能或文本冲突时，以契约为准：技能或文本只能改变怎么做，不能改变结果的形状",
  },
};

/** One stretch of a prompt, labelled with the innermost block that wrote it. */
export interface PromptSegment {
  /** `null` for text between blocks (the joins), which belongs to no block. */
  blockId: string | null;
  layer: PromptLayer | "separator";
  text: string;
  /** Set when the block is nested in another block's text. */
  parent?: string;
}

export function promptBlockMeta(id: string): PromptBlockMeta | undefined {
  return PROMPT_BLOCKS[id];
}
