<script setup lang="ts">
import { ref, computed } from "vue";
import { withBase } from "vitepress";
import FeatureUpdates from './FeatureUpdates.vue';

const logo = withBase("/logo-mark.png");
const consoleUrl = withBase("/zh/guide/using-dev-agent#console");

const tabs = [
  { id: "review", label: "MR Review" },
  { id: "fix", label: "MR Fix & Batch" },
  { id: "plan", label: "Issue Plan 审批" },
] as const;
type TabId = (typeof tabs)[number]["id"];
const active = ref<TabId>("review");
const activeIndex = computed(() => tabs.findIndex((t) => t.id === active.value));

function onTabKey(e: KeyboardEvent) {
  const i = activeIndex.value;
  let next = -1;
  if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
  else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = tabs.length - 1;
  if (next >= 0) {
    e.preventDefault();
    active.value = tabs[next].id;
    (document.getElementById(`ca-tab-${tabs[next].id}`) as HTMLElement | null)?.focus();
  }
}
</script>

<template>
  <div class="ca-landing">
    <!-- Hero -->
    <section class="ca-hero" aria-labelledby="ca-hero-title">
      <div class="ca-wrap">
        <div class="ca-hero-grid">
          <div class="ca-hero-copy">
            <p class="ca-eyebrow">Dev Agent · GitLab</p>
            <h1 id="ca-hero-title">把 AI Agent 装进<br />GitLab 工作流</h1>
            <p class="ca-lead">在 Merge Request 和 Issue 上监听事件，在隔离容器里完成代码审查、方案设计、修复与批量改动，把结果回写 GitLab。请求机器人做 reviewer，剩下的交给 Agent。</p>
            <div class="ca-hero-actions">
              <a class="ca-btn ca-btn-primary ca-btn-lg" :href="withBase('/zh/guide/getting-started')">快速上手</a>
              <a class="ca-btn ca-btn-lg" :href="consoleUrl">控制台指南</a>
            </div>
            <p class="ca-hero-note">在控制台勾选仓库即可接入，不改项目的 CI 配置 · 支持 Codex、Claude Code、opencode</p>
          </div>

          <div class="ca-panel ca-thread" aria-labelledby="ca-mock-title">
            <div class="ca-panel-head">
              <div class="ca-mock-title" id="ca-mock-title"><span class="ca-st completed">已合并</span><span>!42 · 修复 orders_spec 时序依赖</span></div>
              <span class="ca-mock-meta">MR 评论 · 示例数据</span>
            </div>
            <ol class="ca-thread-list">
              <li class="ca-thread-item">
                <span class="ca-thread-av" aria-hidden="true">开</span>
                <div>
                  <p class="ca-thread-meta"><strong>开发者</strong> 把 <strong>dev-agent</strong> 加为 reviewer · 10:02</p>
                  <div class="ca-thread-body"><p>顺手看一下 <code>spec/</code> 下的改动，重点是时序。</p></div>
                </div>
              </li>
              <li class="ca-thread-item">
                <span class="ca-thread-av bot" aria-hidden="true"><img :src="logo" width="28" height="28" alt="" /></span>
                <div>
                  <p class="ca-thread-meta"><strong>dev-agent</strong> · 状态评论 · 10:02 → 10:09</p>
                  <div class="ca-thread-body">
                    <p><span class="ca-st completed">Review 完成</span> agent: codex · scope: diff · 2 条讨论</p>
                    <ul>
                      <li><code>orders_spec.rb:42</code> 断言依赖系统时间，建议注入时钟</li>
                      <li><code>time_helpers.rb</code> 新增 helper 未加类型注释</li>
                    </ul>
                  </div>
                </div>
              </li>
              <li class="ca-thread-item">
                <span class="ca-thread-av" aria-hidden="true">开</span>
                <div>
                  <p class="ca-thread-meta"><strong>开发者</strong> · 10:11</p>
                  <div class="ca-thread-body"><p><code>/fix --no-plan 按第一条建议注入时钟，并补齐类型注释</code></p></div>
                </div>
              </li>
              <li class="ca-thread-item">
                <span class="ca-thread-av bot" aria-hidden="true"><img :src="logo" width="28" height="28" alt="" /></span>
                <div>
                  <p class="ca-thread-meta"><strong>dev-agent</strong> · 10:18</p>
                  <div class="ca-thread-body"><p><span class="ca-st completed">已推送</span> 1 个提交 · 测试通过 · Co-authored-by: dev-agent</p></div>
                </div>
              </li>
            </ol>
          </div>
        </div>

        <ul class="ca-points" aria-label="核心卖点">
          <li><h3>接入现有 GitLab 项目</h3><p>在控制台勾选仓库即可接入：机器人自动加为项目成员并配好 webhook，不改项目的 CI 配置。把 bot 加为 reviewer 即触发。</p></li>
          <li><h3>多 Agent 可切换</h3><p>Codex（默认）、Claude Code、opencode。部署级默认，每条命令可用 <code>--agent</code> 覆盖，个人 / 项目 / group 层可设偏好。</p></li>
          <li><h3>人在环路的审批流</h3><p>Issue → 生成实现方案 → Plannotator 批注 → <code>/plan approve</code> → 机器人实现并开 Draft MR。</p></li>
          <li><h3>隔离的执行环境</h3><p>每个任务在 Docker runner 里跑，工作区路径稳定，MR 生命周期内容器保留，重跑与后续命令直接复用上下文。</p></li>
        </ul>
      </div>
    </section>

    <!-- Workflow -->
    <section class="ca-sec" id="workflow" aria-labelledby="ca-wf-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">工作流程</p>
          <h2 id="ca-wf-title">三步：GitLab 事件、隔离执行、结果回写</h2>
          <p class="ca-lead">机器人不替代 GitLab。评审、讨论与合并仍在 GitLab 完成，它只在中间接管执行，并把每一步写回 MR 或 Issue。</p>
        </div>
        <ol class="ca-stages">
          <li class="ca-stage"><span class="ca-stage-n">01</span><h3>GitLab 事件</h3><p>webhook 收到 MR 请求 reviewer、Issue 指派或评论中的 slash command。head commit 更新会自动重审，旧任务被取代。</p></li>
          <li class="ca-stage"><span class="ca-stage-n">02</span><h3>隔离 Agent 执行</h3><p>任务在 Docker runner 里运行，工作区路径稳定，MR 生命周期内容器保留。runner 预装 RTK、CodeGraph、glab，启动时初始化代码索引。</p></li>
          <li class="ca-stage is-gate">
            <span class="ca-stage-n">03</span><h3>结果回写</h3>
            <p>Review 以 MR discussion 加一条持续更新的状态评论回写；Fix 提交并 push 到源分支；Plan 在批准后开出 Draft MR。</p>
            <span class="ca-gate-tag"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>写操作默认需人工 <code>/plan approve</code></span>
            <span class="ca-gate-tag"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>Developer+ 可 <code>/fix --no-plan</code> 直接实施</span>
          </li>
        </ol>
      </div>
    </section>

    <!-- Scenarios -->
    <section class="ca-sec" id="scenarios" aria-labelledby="ca-sc-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">三大场景</p>
          <h2 id="ca-sc-title">Review、Fix、Plan —— 全部在 GitLab 里完成</h2>
          <p class="ca-lead">同一个机器人，三种进入方式：请求 reviewer、在 MR 评论里下命令、把 Issue 指派给它。</p>
        </div>
        <div class="ca-tabs" role="tablist" aria-label="场景" @keydown="onTabKey">
          <button
            v-for="t in tabs" :key="t.id" type="button" role="tab"
            :id="`ca-tab-${t.id}`" :aria-controls="`ca-scene-${t.id}`"
            :aria-selected="active === t.id" :tabindex="active === t.id ? 0 : -1"
            @click="active = t.id"
          >{{ t.label }}</button>
        </div>

        <div v-show="active === 'review'" class="ca-scene" id="ca-scene-review" role="tabpanel" aria-labelledby="ca-tab-review">
          <div>
            <h3>MR 自动 Review</h3>
            <ul>
              <li>请求 bot 为 reviewer（或 assignee 兼容模式）即创建 review 任务。对新 MR 自动自请求 reviewer 为可选项，默认关闭。</li>
              <li>head commit 更新自动重审，旧任务被取代，避免并发混乱。</li>
              <li>只读：不改文件、不 push。结果以 MR discussion 加一条持续更新的状态评论回写。</li>
              <li>支持 <code>--scope diff|full</code>。打开审查视图可以回看已审查提交的差异，比较两次审查并查看可用的悬停上下文。</li>
              <li>回复 bot 开的讨论会带上下文重新评估；MR 合并、关闭、移除 reviewer 或 <code>/cancel</code> 时自动收尾并回收容器。</li>
            </ul>
          </div>
          <div class="ca-panel ca-code-card">
            <div class="ca-code-head"><span>MR 状态评论 · 示例</span><span class="ca-demo-tag">示例数据</span></div>
            <pre class="ca-codeblock"><code><span class="c">## dev-agent · review</span>
<span class="k">status</span>: <span class="s">completed</span>   <span class="k">agent</span>: <span class="s">codex</span>   <span class="k">scope</span>: <span class="s">diff</span>
<span class="k">head</span>: <span class="s">a1f3c9e</span>   <span class="k">discussions</span>: 2   <span class="k">integration</span>: skipped

<span class="c">回复本讨论可触发 follow-up；`/cancel` 取消当前任务。</span></code></pre>
          </div>
        </div>

        <div v-show="active === 'fix'" class="ca-scene" id="ca-scene-fix" role="tabpanel" aria-labelledby="ca-tab-fix">
          <div>
            <h3>MR Fix 与 Batch</h3>
            <ul>
              <li><code>/fix &lt;要求&gt;</code>：先出修复计划等 <code>/plan approve</code>。Developer+ 可用 <code>--no-plan</code> 直接在 MR 源分支修改、测试、提交并 push。</li>
              <li><code>/batch</code> 加一份 checklist：一次完成多项改动。</li>
              <li><code>/ci-rebase</code>：把源分支 rebase 到目标分支并解冲突，不需审批。</li>
              <li>回复 bot 的未解决 review 讨论会自动触发 follow-up；<code>/ask &lt;问题&gt;</code> 可在已有上下文里追问。</li>
              <li>提交归因到真实触发人（附 Co-authored-by），push 始终用 bot 身份。</li>
              <li><span class="ca-tag-opt">可选 · 默认关闭</span> 评论命中规则或 pipeline 失败时自动排队 <code>MR_AUTO_FIX</code>；基础设施失败会先自动重试。</li>
            </ul>
          </div>
          <div class="ca-panel ca-code-card">
            <div class="ca-code-head"><span>MR 评论 · 示例</span><span class="ca-demo-tag">示例数据</span></div>
            <pre class="ca-codeblock"><code>/batch --no-plan
- [ ] 把 <span class="s">orders_spec.rb</span> 里的 sleep 换成注入时钟
- [ ] 为 <span class="s">time_helpers.rb</span> 补类型注释
- [ ] 更新 CHANGELOG 的 Unreleased 段

<span class="c"># 换一个 agent 执行同样的修复</span>
/fix --agent claude 按上面的 checklist 处理</code></pre>
          </div>
        </div>

        <div v-show="active === 'plan'" class="ca-scene" id="ca-scene-plan" role="tabpanel" aria-labelledby="ca-tab-plan">
          <div>
            <h3>Issue 方案审批流（Plan → Approve → Draft MR）</h3>
            <ul>
              <li>Issue 指派给 bot 时先发中文引导说明，不盲跑任务。</li>
              <li>通过标签（如 <code>kind/bug</code>、<code>copilot/planned</code>）或 <code>/plan revise &lt;反馈&gt;</code> 生成或修订方案，产出 Plannotator 可批注的 plan artifact。</li>
              <li><code>/plan status</code> 查看进度；<code>/plan approve</code> 后由写方案的同一 Agent 实现，创建 issue 分支、提交并打开 Draft MR。</li>
              <li>上下文跨任务继承（plan / fix），可用 <code>/clear-context</code> 重置。</li>
              <li>待人工审批的方案同时出现在控制台「待审批」列表。</li>
            </ul>
          </div>
          <div class="ca-panel ca-code-card">
            <div class="ca-code-head"><span>Issue 时间线 · 示例</span><span class="ca-demo-tag">示例数据</span></div>
            <pre class="ca-codeblock"><code><span class="c">#214 结算页偶发重复下单</span>
指派 → dev-agent          <span class="s">bot 回复引导说明</span>
加标签 kind/bug          <span class="s">生成方案 v1（Plannotator）</span>
/plan revise 补幂等键    <span class="s">方案 v2</span>
/plan approve            <span class="s">创建分支 issue-214 · 打开 Draft MR !131</span></code></pre>
          </div>
        </div>
      </div>
    </section>

    <FeatureUpdates language="zh" />

    <!-- Commands -->
    <section class="ca-sec" id="commands" aria-labelledby="ca-cmd-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">Slash Command 速查</p>
          <h2 id="ca-cmd-title">在 MR 或 Issue 评论里一站式操作</h2>
          <p class="ca-lead">所有命令都在 GitLab 评论中输入。选项、权限与是否启动任务见 <a :href="withBase('/zh/guide/using-dev-agent#commands')">命令参考</a>。</p>
        </div>
        <div class="ca-panel">
          <table class="ca-cmd-table">
            <thead><tr><th scope="col">命令</th><th scope="col">作用</th></tr></thead>
            <tbody>
              <tr><td><code>/review</code></td><td>手动 review，可指定 agent、scope、是否集成验证</td></tr>
              <tr><td><code>/fix &lt;要求&gt;</code></td><td>生成修复计划；<code>--no-plan</code> 直接在 MR 源分支修改、提交并 push</td></tr>
              <tr><td><code>/batch</code> + checklist</td><td>一次完成多项改动</td></tr>
              <tr><td><code>/ci-rebase</code></td><td>把源分支 rebase 到目标分支并解冲突</td></tr>
              <tr><td><code>/plan status|revise|approve</code></td><td>查看进度、修订方案、批准后实现并开 Draft MR</td></tr>
              <tr><td><code>/session open|close|url</code></td><td>打开保留容器的 WebTTY 会话</td></tr>
              <tr><td><code>/ask &lt;问题&gt;</code></td><td>在已有上下文里追问，不改代码</td></tr>
              <tr><td><code>/help</code> <code>/clear-context</code> <code>/cancel</code></td><td>帮助、清上下文、取消</td></tr>
              <tr><td><code>--agent codex|claude|opencode</code></td><td>写在命令正文之前，让本次任务在指定 Agent 上执行</td></tr>
            </tbody>
          </table>
        </div>
        <p class="ca-note"><code>/fix</code>、<code>/batch</code>、<code>/ci-rebase</code>、<code>/plan approve</code> 需要项目 Developer 及以上权限。动态技能与 WebTTY 会话的可用性取决于运行后端和登录凭证。</p>
      </div>
    </section>

    <!-- Console -->
    <section class="ca-sec" id="console" aria-labelledby="ca-console-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">控制台</p>
          <h2 id="ca-console-title">全过程可见的 Web 控制台</h2>
          <p class="ca-lead">使用访问者本人的 GitLab OAuth 登录，权限跟随用户。四块主要视图：</p>
        </div>
        <div class="ca-console-grid">
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>任务</h3><span class="ca-st running">运行中 3</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list">
                <li><span>!412 <code>shop-backend</code> review</span><span class="ca-st completed">已完成</span></li>
                <li><span>!409 <code>infra-images</code> fix</span><span class="ca-st running">运行中</span></li>
                <li><span>#88 <code>docs-site</code> plan</span><span class="ca-st blocked">待审批</span></li>
                <li><span>!401 <code>shop-backend</code> review</span><span class="ca-st pending">已取代</span></li>
              </ul>
              <div class="ca-stage-row" aria-label="worker 阶段示意"><span class="done">认证检查</span><span class="done">准备 workspace</span><span class="now">Agent 执行</span><span>回写 GitLab</span></div>
            </div>
            <p class="ca-console-foot">任务详情包含运行过程转录、回写状态、技能快照与溯源。示例数据。</p>
          </article>
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>Token 消耗</h3><span class="ca-demo-tag">示例数据</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list">
                <li><span>按 Agent · Codex</span><code>1.02M</code></li>
                <li><span>按 Agent · Claude Code</span><code>0.54M</code></li>
                <li><span>按 Agent · opencode</span><code>0.28M</code></li>
                <li><span>按项目 · shop-backend</span><code>0.92M</code></li>
              </ul>
            </div>
            <p class="ca-console-foot">按模型 / Agent / 项目看消耗与成本趋势，找出花得最多的任务。</p>
          </article>
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>待审批</h3><span class="ca-st blocked">2 项</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list">
                <li><span>#88 登录页表单校验重构 · 方案 v2</span><code>/plan approve</code></li>
                <li><span>#91 CI 缓存策略调整 · 方案 v1</span><code>/plan revise</code></li>
              </ul>
            </div>
            <p class="ca-console-foot">等待人工审批的 Issue 计划与 MR 修复计划，可跳到 Plannotator 批注或归档页。</p>
          </article>
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>设置</h3><span class="ca-demo-tag">示意</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list">
                <li><span>默认 Agent</span><code>codex</code></li>
                <li><span>我的凭证</span><span class="ca-st completed">已验证可用</span></li>
                <li><span>凭证绑定</span><span>项目 / group / 系统</span></li>
                <li><span>仓库接入</span><span class="ca-st completed">已配置 12</span></li>
              </ul>
            </div>
            <p class="ca-console-foot">个人凭证（含界面交互式登录）、运行偏好、凭证绑定与一键仓库接入。<a :href="withBase('/zh/guide/using-dev-agent#console')">控制台指南 →</a></p>
          </article>
        </div>
      </div>
    </section>

    <!-- Platform -->
    <section class="ca-sec" id="platform" aria-labelledby="ca-plat-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">平台</p>
          <h2 id="ca-plat-title">多 Agent、隔离运行、可运维</h2>
        </div>
        <div class="ca-plat">
          <article class="ca-panel"><h3>多 Agent 可切换</h3><ul><li>Codex（默认）、Claude Code、opencode</li><li>部署级默认 Agent，控制台运行时可改</li><li>每条命令可用 <code>--agent</code> 覆盖；可以在授权的范围管理运行偏好</li></ul></article>
          <article class="ca-panel"><h3>隔离的运行环境</h3><ul><li>隔离 Docker runner，稳定的 workspace 路径</li><li>MR 生命周期内保留容器与 workspace，后续任务复用上下文</li><li>WebTTY / CLI attach</li><li>镜像预装 RTK、CodeGraph、glab，启动时初始化代码索引</li><li>任务前自动认证检查，失败进入 <code>BLOCKED_AUTH</code> 并在 MR 上说明</li></ul></article>
          <article class="ca-panel"><h3>技能包与角色槽位</h3><ul><li>提示词与技术栈无关，评审 / 修复 / 计划各有内置通用方法</li><li>登记 git 仓库为技能包，按提交号锁定版本</li><li>项目 / group 按槽位绑定技能，替换通用方法；输出契约始终由 dev-agent 决定</li></ul></article>
          <article class="ca-panel"><h3>安全与凭据</h3><ul><li>bot token 只用于 webhook 与后台任务，不注入用户 session</li><li>凭据按每凭证目录管理，绑定项目 / group / 系统层级，镜像不烘焙个人凭据</li><li>提交归因到真实触发人（Co-authored-by），push 始终用 bot 身份</li><li>webhook secret、忽略用户、项目 allowlist</li></ul></article>
          <article class="ca-panel"><h3>存储与队列</h3><ul><li>存储：内存或 Prisma / Postgres</li><li>队列：进程内或 BullMQ / Redis，按需水平扩展</li><li>任务去重、重试、取消、保留策略；回写失败可重试</li></ul></article>
          <article class="ca-panel"><h3>部署</h3><ul><li>GitHub Actions 构建并验证镜像</li><li>Docker Compose 自托管部署</li><li>发布镜像按摘要固定版本</li><li><a :href="withBase('/zh/operations/deploy')">阅读部署文档 →</a></li></ul></article>
        </div>
      </div>
    </section>

    <!-- Onboarding -->
    <section class="ca-sec" id="onboarding" aria-labelledby="ca-ob-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">接入</p>
          <h2 id="ca-ob-title">在界面上勾选仓库，不改 CI 配置</h2>
          <p class="ca-lead">机器人通过项目成员身份和 Webhook 接收事件。项目自己的 <code>.gitlab-ci.yml</code> 可以照常使用。</p>
        </div>
        <div class="ca-steps">
          <ol class="ca-step-list">
            <li class="ca-step"><span class="ca-step-n">1</span><div><h3>在控制台接入仓库</h3><p>用 GitLab OAuth 登录控制台，进入「项目设置 → 仓库接入」，匹配并勾选你有 Maintainer / Owner 权限的项目，确认后机器人会自动加为 Developer 并配好 Webhook。也可以手动在 GitLab 的 Settings → Webhooks 中配置。</p></div></li>
            <li class="ca-step"><span class="ca-step-n">2</span><div><h3>把 bot 加为 reviewer，或把 Issue 指派给 bot</h3><p>MR 上请求 bot 做 reviewer 即触发 review；Issue 指派给 bot 会先收到中文引导说明，不会盲跑任务。</p></div></li>
            <li class="ca-step"><span class="ca-step-n">3</span><div><h3>在评论里下命令</h3><p>用 <code>/review</code>、<code>/fix</code>、<code>/plan approve</code> 等 slash command 推进后续工作，结果回写到 MR / Issue，并在控制台可见。</p></div></li>
          </ol>
          <div class="ca-panel ca-code-card">
            <div class="ca-code-head"><span>MR 评论示例</span><span class="ca-demo-tag">slash command</span></div>
            <pre class="ca-codeblock"><code><span class="c"># 手动 review，指定 agent 与范围</span>
<span class="k">/review</span> --agent <span class="s">claude</span> --scope <span class="s">full</span>

<span class="c"># 直接在源分支修改、测试、提交并 push</span>
<span class="k">/fix</span> --no-plan 把 orders_spec 里依赖时间的断言改成固定时间

<span class="c"># 给 Issue 出方案，批准后由机器人实现并开 Draft MR</span>
<span class="k">/plan</span> revise 目标：分页改为服务端；约束：不改 API 路径
<span class="k">/plan</span> approve</code></pre>
            <p class="ca-note" style="margin: 0"><a :href="withBase('/zh/guide/getting-started#connect-project')">接入仓库详细步骤 →</a> · <a :href="withBase('/zh/operations/auth')">接入凭证 →</a></p>
          </div>
        </div>
      </div>
    </section>

    <!-- FAQ -->
    <section class="ca-sec" id="faq" aria-labelledby="ca-faq-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">常见问题</p>
          <h2 id="ca-faq-title">接入前最常被问到的几件事</h2>
        </div>
        <div class="ca-faq">
          <details>
            <summary>Review 会改我的代码吗？</summary>
            <p class="ca-faq-a">不会。Review 任务是只读的：不改文件、不 push，结果以 MR discussion 和一条持续更新的状态评论回写。只有 <code>/fix</code>、<code>/batch</code>、<code>/ci-rebase</code> 和 <code>/plan approve</code> 之后的实现才会提交代码。</p>
          </details>
          <details>
            <summary>可以中止正在运行的任务吗？</summary>
            <p class="ca-faq-a">可以。在 MR 评论里发 <code>/cancel</code>，或在控制台任务详情里取消；MR 合并、关闭或移除 reviewer 时也会自动收尾并回收容器。head commit 更新后旧的 review 任务会被取代。</p>
          </details>
          <details>
            <summary>需要改项目的 CI 配置吗？</summary>
            <p class="ca-faq-a">不需要。在控制台勾选仓库即可完成接入（机器人加为 Developer 并配好 webhook），也可以手动配置 webhook。可选的自动修复（<code>MR_AUTO_FIX_ENABLED</code>）和自动自请求 reviewer（<code>AUTO_ASSIGN_BOT_REVIEWER</code>）可按部署需求配置。</p>
          </details>
          <details>
            <summary>任务提示 BLOCKED_AUTH 或 BLOCKED_CREDENTIAL_SCOPE 怎么办？</summary>
            <p class="ca-faq-a">前者是 runner 凭证不可用，找管理员；后者是严格模式下该项目没有绑定可用凭证，在「项目设置 → 凭证绑定」绑一条（需要 Developer 及以上权限），或找项目 Maintainer。</p>
          </details>
          <details>
            <summary>/session 为什么没反应？</summary>
            <p class="ca-faq-a">先确认会话已开启、登录身份有项目访问权限，再从控制台连接。不同运行后端支持的会话操作见 <a :href="consoleUrl">使用指南</a>。</p>
          </details>
          <details>
            <summary>支持 GitLab 以外的代码平台吗？</summary>
            <p class="ca-faq-a">当前只支持 GitLab。事件监听、slash command、回写与 OAuth 登录都是围绕 GitLab 的 MR 与 Issue 设计的。</p>
          </details>
        </div>
      </div>
    </section>

    <!-- Docs tiers (compact) -->
    <section class="ca-sec ca-tiers" id="docs" aria-labelledby="ca-docs-title">
      <div class="ca-wrap">
        <div class="ca-tiers-grid">
          <div>
            <p class="ca-eyebrow">文档</p>
            <h2 id="ca-docs-title">按角色阅读</h2>
            <a :href="withBase('/zh/overview')">文档总览 →</a>
          </div>
          <ul class="ca-tier-list">
            <li><span class="ca-aud-idx">使用者</span><a :href="withBase('/zh/guide/getting-started')">快速上手</a><a :href="withBase('/zh/guide/getting-started#connect-project')">接入仓库</a><a :href="withBase('/zh/operations/auth')">接入凭证</a><a :href="withBase('/zh/guide/using-dev-agent#commands')">命令参考</a><a :href="withBase('/zh/guide/using-dev-agent#console')">Web 控制台</a></li>
            <li><span class="ca-aud-idx">运维</span><a :href="withBase('/zh/operations/deploy')">部署</a><a :href="withBase('/zh/operations/auth')">认证与凭证</a><a :href="withBase('/zh/operations/environment-variables')">环境变量</a></li>
            <li><span class="ca-aud-idx">开发者</span><a :href="withBase('/zh/development/')">开发者手册</a><a :href="withBase('/zh/development/architecture')">架构</a><a :href="withBase('/zh/development/gitlab-webhook')">Webhook 契约</a><a :href="withBase('/zh/development/e2e-testing')">端到端验证</a><a :href="withBase('/zh/development/testing')">测试约定</a></li>
          </ul>
        </div>
      </div>
    </section>

    <!-- CTA -->
    <section class="ca-cta" aria-labelledby="ca-cta-title">
      <div class="ca-wrap">
        <div class="ca-panel">
          <div>
            <h2 id="ca-cta-title">部署到自己的环境</h2>
            <p>从源码启动第一个实例，或在正式发布后使用镜像清单部署。</p>
          </div>
          <div class="ca-cta-actions">
            <a class="ca-btn ca-btn-primary ca-btn-lg" :href="consoleUrl">控制台指南</a>
            <a class="ca-btn ca-btn-lg" :href="withBase('/zh/operations/deploy')">部署文档</a>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
