<script setup lang="ts">
import { computed, ref } from "vue";
import { withBase } from "vitepress";
import FeatureUpdates from './FeatureUpdates.vue';

const logo = withBase("/logo-mark.png");
const consoleUrl = withBase("/guide/console");

const scenarios = [
  {
    id: "review", name: "MR Review", title: "Review a merge request",
    bullets: [
      "Request the bot as a reviewer or enter /review in a GitLab comment.",
      "When review views are enabled for the project, open one to inspect findings, compare revisions, and use available hover context.",
      "Review leaves the source branch intact and writes feedback and task status to GitLab.",
    ],
    sample: "## Review status\nstatus: completed\nagent: codex\nscope: diff\nreviewed revision: a1f3c9e\ndiscussions: 2",
  },
  {
    id: "fix", name: "MR Fix & Batch", title: "Fix changes on a merge request",
    bullets: [
      "Use /fix to request a plan. Approve it in GitLab when it is ready.",
      "Group related changes with /batch and a checklist.",
      "Authorized users can use --no-plan to request direct implementation where the deployment allows it.",
    ],
    sample: "/batch\n- [ ] Inject a clock into orders_spec.rb\n- [ ] Add types to time_helpers.rb\n- [ ] Add an unreleased changelog entry",
  },
  {
    id: "plan", name: "Issue plan approval", title: "Approve a plan and open a draft merge request",
    bullets: [
      "Start from a GitLab issue and review the proposed implementation.",
      "Revise the plan with /plan revise or check its progress with /plan status.",
      "After /plan approve, the bot can implement the plan and open a draft merge request.",
    ],
    sample: "/plan revise Keep the existing API paths\n/plan status\n/plan approve",
  },
] as const;
const active = ref(0);
const scenario = computed(() => scenarios[active.value]);

function onScenarioKey(event: KeyboardEvent) {
  const last = scenarios.length - 1;
  const positions = {
    ArrowRight: active.value === last ? 0 : active.value + 1,
    ArrowLeft: active.value === 0 ? last : active.value - 1,
    Home: 0,
    End: last,
  };
  if (!(event.key in positions)) return;
  event.preventDefault();
  active.value = positions[event.key as keyof typeof positions];
  document.getElementById(`ca-tab-${scenario.value.id}`)?.focus();
}
</script>

<template>
  <div class="ca-landing">
    <section class="ca-hero" aria-labelledby="ca-hero-title">
      <div class="ca-wrap">
        <div class="ca-hero-grid">
          <div class="ca-hero-copy">
            <p class="ca-eyebrow">Dev Agent · GitLab</p>
            <h1 id="ca-hero-title">Put an AI agent<br />into your GitLab workflow</h1>
            <p class="ca-lead">It listens to Merge Request and Issue events, runs code review, planning, fixes and batch changes in an isolated container, and writes the results back to GitLab. Request the bot as a reviewer — the agent does the rest.</p>
            <div class="ca-hero-actions">
              <a class="ca-btn ca-btn-primary ca-btn-lg" :href="withBase('/guide/getting-started')">Getting started</a>
              <a class="ca-btn ca-btn-lg" :href="consoleUrl">Console guide</a>
            </div>
            <p class="ca-hero-note">Connect a repository with its existing CI. Codex and OpenCode are bundled. Claude Code is an optional add-on.</p>
          </div>

          <div class="ca-panel ca-thread" aria-labelledby="ca-mock-title">
            <div class="ca-panel-head">
              <div class="ca-mock-title" id="ca-mock-title"><span class="ca-st completed">Merged</span><span>!42 · fix orders_spec timing dependency</span></div>
              <span class="ca-mock-meta">MR comments · sample data</span>
            </div>
            <ol class="ca-thread-list">
              <li class="ca-thread-item">
                <span class="ca-thread-av" aria-hidden="true">D</span>
                <div>
                  <p class="ca-thread-meta"><strong>Developer</strong> requested <strong>dev-agent</strong> as reviewer · 10:02</p>
                  <div class="ca-thread-body"><p>Please look at the changes under <code>spec/</code>, especially timing.</p></div>
                </div>
              </li>
              <li class="ca-thread-item">
                <span class="ca-thread-av bot" aria-hidden="true"><img :src="logo" width="28" height="28" alt="" /></span>
                <div>
                  <p class="ca-thread-meta"><strong>dev-agent</strong> · status note · 10:02 → 10:09</p>
                  <div class="ca-thread-body">
                    <p><span class="ca-st completed">Review done</span> agent: codex · scope: diff · 2 discussions</p>
                    <ul>
                      <li><code>orders_spec.rb:42</code> assertion depends on wall-clock time; inject a clock</li>
                      <li><code>time_helpers.rb</code> new helper lacks type annotations</li>
                    </ul>
                  </div>
                </div>
              </li>
              <li class="ca-thread-item">
                <span class="ca-thread-av" aria-hidden="true">D</span>
                <div>
                  <p class="ca-thread-meta"><strong>Developer</strong> · 10:11</p>
                  <div class="ca-thread-body"><p><code>/fix --no-plan inject a clock per the first finding and add the type annotations</code></p></div>
                </div>
              </li>
              <li class="ca-thread-item">
                <span class="ca-thread-av bot" aria-hidden="true"><img :src="logo" width="28" height="28" alt="" /></span>
                <div>
                  <p class="ca-thread-meta"><strong>dev-agent</strong> · 10:18</p>
                  <div class="ca-thread-body"><p><span class="ca-st completed">Pushed</span> 1 commit · tests green · Co-authored-by: dev-agent</p></div>
                </div>
              </li>
            </ol>
          </div>
        </div>

        <ul class="ca-points" aria-label="Highlights">
          <li><h3>Connect an existing project</h3><p>Tick a repository in the console: the bot adds itself as a project member and configures the webhook. Requesting it as reviewer is the trigger.</p></li>
          <li><h3>Switchable agents</h3><p>Codex and OpenCode are bundled. Claude Code is optional. For supported commands, use <code>--agent</code> to select the agent.</p></li>
          <li><h3>Human approval</h3><p>Review an issue plan and use <code>/plan approve</code> to start implementation and open a Draft MR. The Plannotator add-on adds inline annotations.</p></li>
          <li><h3>Isolated runtime</h3><p>Docker can retain a merge request workspace for follow-up work. Eligible tasks run in Substrate Actors when configured.</p></li>
        </ul>
      </div>
    </section>

    <section class="ca-sec" id="audience" aria-labelledby="ca-aud-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">Documentation tiers</p>
          <h2 id="ca-aud-title">Find your role, read only that tier</h2>
          <p class="ca-lead">Find the guides for your role, or browse the <a :href="withBase('/overview')">documentation overview</a>.</p>
        </div>
        <div class="ca-audience">
          <article class="ca-panel ca-aud">
            <span class="ca-aud-idx">01 · Users</span>
            <h3>Using the bot on GitLab</h3>
            <p>Developers who write code, open MRs and handle issues. No environment variables required.</p>
            <ul>
              <li><a :href="withBase('/guide/getting-started')">Getting started →</a></li>
              <li><a :href="withBase('/guide/connect-repository')">Connect a repository →</a></li>
              <li><a :href="withBase('/guide/credentials')">Credentials →</a></li>
              <li><a :href="withBase('/guide/commands')">Command reference →</a></li>
              <li><a :href="withBase('/guide/console')">Web console →</a></li>
              <li><a :href="withBase('/guide/session')">Interactive sessions →</a></li>
            </ul>
          </article>
          <article class="ca-panel ca-aud">
            <span class="ca-aud-idx">02 · Operators</span>
            <h3>Deploying and onboarding</h3>
            <p>Environment variables, images, credentials, repository onboarding, and "why did nothing trigger".</p>
            <ul>
              <li><a :href="withBase('/operations/deploy')">Self-hosted deployment →</a></li>
              <li><a :href="withBase('/operations/auth')">Runner auth & credentials →</a></li>
              <li><a :href="withBase('/operations/environment-variables')">Environment variable reference →</a></li>
            </ul>
          </article>
          <article class="ca-panel ca-aud">
            <span class="ca-aud-idx">03 · Contributors</span>
            <h3>Contributing to Dev Agent</h3>
            <p>Architecture, webhook contract, skill packages and role slots, e2e testing and testing conventions.</p>
            <ul>
              <li><a :href="withBase('/development/')">Developer handbook →</a></li>
              <li><a :href="withBase('/development/architecture')">Architecture →</a></li>
              <li><a :href="withBase('/development/gitlab-webhook')">Webhook contract →</a></li>
              <li><a :href="withBase('/development/e2e-testing')">e2e testing →</a></li>
              <li><a :href="withBase('/development/testing')">Testing conventions →</a></li>
            </ul>
          </article>
        </div>
      </div>
    </section>

    <section class="ca-sec" id="workflow" aria-labelledby="ca-wf-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">How it works</p>
          <h2 id="ca-wf-title">Three steps: GitLab event, isolated run, write-back</h2>
          <p class="ca-lead">The bot does not replace GitLab. Review, discussion and merging stay in GitLab; it only takes over execution in the middle and writes every step back to the MR or Issue.</p>
        </div>
        <ol class="ca-stages">
          <li class="ca-stage"><span class="ca-stage-n">01</span><h3>GitLab event</h3><p>Webhooks deliver review requests, issue assignments, and slash commands. A new commit restarts review while the bot remains in the configured reviewer or assignee field.</p></li>
          <li class="ca-stage"><span class="ca-stage-n">02</span><h3>Isolated agent run</h3><p>The selected backend isolates the task. Docker can reuse a retained merge request workspace, and Substrate uses a remote sandbox.</p></li>
          <li class="ca-stage is-gate">
            <span class="ca-stage-n">03</span><h3>Write-back</h3>
            <p>Review posts MR discussions plus one continuously updated status note; Fix commits and pushes to the source branch; Approved issue plans can open a Draft MR. Approved MR plans update the existing source branch.</p>
            <span class="ca-gate-tag"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>Writes need <code>/plan approve</code> by default</span>
            <span class="ca-gate-tag"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>Developer+ may <code>/fix --no-plan</code></span>
          </li>
        </ol>
      </div>
    </section>

    <section id="scenarios" class="ca-sec" aria-labelledby="ca-sc-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">GitLab workflows</p>
          <h2 id="ca-sc-title">Review, fix, and plan in GitLab</h2>
          <p class="ca-lead">Request a reviewer, leave a command in a comment, or give the bot an issue to plan.</p>
        </div>
        <div class="ca-tabs" role="tablist" aria-label="GitLab workflows" @keydown="onScenarioKey">
          <button
            v-for="(option, index) in scenarios" :key="option.id" :id="`ca-tab-${option.id}`"
            type="button" role="tab" aria-controls="ca-scenario-panel"
            :aria-selected="active === index" :tabindex="active === index ? 0 : -1"
            @click="active = index"
          >{{ option.name }}</button>
        </div>
        <div id="ca-scenario-panel" class="ca-scene" role="tabpanel" :aria-labelledby="`ca-tab-${scenario.id}`">
          <div>
            <h3>{{ scenario.title }}</h3>
            <ul><li v-for="line in scenario.bullets" :key="line">{{ line }}</li></ul>
          </div>
          <div class="ca-panel ca-code-card">
            <div class="ca-code-head"><span>GitLab comment</span><span class="ca-demo-tag">Sample data</span></div>
            <pre class="ca-codeblock"><code>{{ scenario.sample }}</code></pre>
          </div>
        </div>
      </div>
    </section>

    <FeatureUpdates language="en" />

    <section class="ca-sec" id="commands" aria-labelledby="ca-cmd-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">Slash commands</p>
          <h2 id="ca-cmd-title">Everything from an MR or Issue comment</h2>
          <p class="ca-lead">All commands are typed in GitLab comments. Options, permissions and whether a task is started: see the <a :href="withBase('/guide/commands')">command reference</a>.</p>
        </div>
        <div class="ca-panel">
          <table class="ca-cmd-table">
            <thead><tr><th scope="col">Command</th><th scope="col">What it does</th></tr></thead>
            <tbody>
              <tr><td><code>/review</code></td><td>Manual review; choose agent, scope, integration validation</td></tr>
              <tr><td><code>/fix &lt;instruction&gt;</code></td><td>Generate a fix plan; <code>--no-plan</code> edits, commits and pushes to the source branch directly</td></tr>
              <tr><td><code>/batch</code> + checklist</td><td>Several changes in one go</td></tr>
              <tr><td><code>/ci-rebase</code></td><td>Rebase the source branch onto the target and resolve conflicts</td></tr>
              <tr><td><code>/plan status|revise|approve</code></td><td>Check or revise a plan. Approval updates the existing MR source branch, or can open a Draft MR for issue work.</td></tr>
              <tr><td><code>/session open|close|url</code></td><td>Manage Docker sessions. Use the <a :href="withBase('/guide/session')">console</a> to manage Substrate sessions. Eligible Substrate users can also open a session with <code>/session open</code>.</td></tr>
              <tr><td><code>/ask &lt;question&gt;</code></td><td>Ask in the existing context; no code changes</td></tr>
              <tr><td><code>/help</code> <code>/clear-context</code> <code>/cancel</code></td><td>Help, clear context, cancel</td></tr>
              <tr><td><code>--agent codex|claude|opencode</code></td><td>Select an agent on supported commands. Use /help for accepted options.</td></tr>
            </tbody>
          </table>
        </div>
        <p class="ca-note"><code>/fix</code>, <code>/batch</code>, <code>/ci-rebase</code> and <code>/plan approve</code> require Developer access or higher on the project. WebTTY availability depends on the runtime and session credentials. Skills are registered as packages and bound to role slots in the console.</p>
      </div>
    </section>

    <section class="ca-sec" id="console" aria-labelledby="ca-console-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">Console</p>
          <h2 id="ca-console-title">Follow work from the console</h2>
          <p class="ca-lead">Sign in with GitLab to see the projects, tasks, and sessions available to your account.</p>
        </div>
        <div class="ca-console-grid">
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>Tasks</h3><span class="ca-st running">3 running</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list">
                <li><span>!42 · checkout</span><span class="ca-st completed">Review completed</span></li>
                <li><span>!37 · docs</span><span class="ca-st running">Fix running</span></li>
                <li><span>#18 · issue</span><span class="ca-st pending">Awaiting approval</span></li>
              </ul>
              <div class="ca-stage-row" aria-label="Worker stages">
                <span class="done">Credentials checked</span><span class="done">Workspace prepared</span><span class="now">Agent running</span><span>Report to GitLab</span>
              </div>
            </div>
            <p class="ca-console-foot">Task details include logs, output, reporting status, and provenance. Sample data.</p>
          </article>
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>Token usage</h3><span class="ca-demo-tag">Sample data</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list"><li><span>Codex</span><span>1.02M</span></li><li><span>Claude Code</span><span>0.54M</span></li><li><span>opencode</span><span>0.28M</span></li></ul>
            </div>
            <p class="ca-console-foot">Compare model, agent, and project usage.</p>
          </article>
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>Approvals</h3><span class="ca-st pending">2 pending</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list"><li><span>#18 · Checkout form plan</span><code>/plan approve</code></li><li><span>#21 · Cache strategy</span><code>/plan revise</code></li></ul>
            </div>
            <p class="ca-console-foot">Open a pending plan, review its scope, and send feedback or approve implementation.</p>
          </article>
          <article class="ca-panel">
            <div class="ca-panel-head"><h3>Settings</h3><span class="ca-demo-tag">Example</span></div>
            <div class="ca-console-body">
              <ul class="ca-mini-list"><li><span>Default agent</span><code>codex</code></li><li><span>Credential binding</span><span>Project / group</span></li><li><span>Repository onboarding</span><span>Configured</span></li></ul>
            </div>
            <p class="ca-console-foot">Manage credentials, runtime preferences, and project onboarding. <a :href="consoleUrl">Console guide →</a></p>
          </article>
        </div>
      </div>
    </section>

    <section class="ca-sec" id="platform" aria-labelledby="ca-plat-title">
      <div class="ca-wrap">
        <div class="ca-sec-head"><p class="ca-eyebrow">Platform</p><h2 id="ca-plat-title">Choose an agent and control its environment</h2></div>
        <div class="ca-plat">
          <article class="ca-panel"><h3>Agents</h3><ul><li>Codex and OpenCode, with Claude Code as an <a :href="withBase('/operations/agent-addons')">optional add-on</a></li><li>Set preferences per scope or pass <code>--agent</code> to a supported command.</li></ul></article>
          <article class="ca-panel"><h3>Execution</h3><ul><li>Isolated Docker workspaces and optional Substrate routing</li><li>Terminal access where supported by the runtime</li></ul></article>
          <article class="ca-panel"><h3>Skills</h3><ul><li>Register and sync Git or npm skill packages.</li><li>Bind a skill to a role slot at the project or group level.</li></ul></article>
          <article class="ca-panel"><h3>Credentials</h3><ul><li>Use the GitLab user identity for console access.</li><li>Bind agent credentials at the authorized scope.</li></ul></article>
          <article class="ca-panel"><h3>Storage and queues</h3><ul><li>PostgreSQL for persistent task data</li><li>Use an in-process queue or BullMQ with Redis</li></ul></article>
          <article class="ca-panel"><h3>Deployment</h3><ul><li>Build and verify images with GitHub Actions.</li><li><a :href="withBase('/operations/deploy')">Deploy on your infrastructure →</a></li></ul></article>
        </div>
      </div>
    </section>

    <section class="ca-sec" id="onboarding" aria-labelledby="ca-ob-title">
      <div class="ca-wrap">
        <div class="ca-sec-head">
          <p class="ca-eyebrow">Onboarding</p>
          <h2 id="ca-ob-title">Tick a repository in the UI, no CI changes</h2>
        </div>
        <div class="ca-steps">
          <ol class="ca-step-list">
            <li class="ca-step"><span class="ca-step-n">1</span><div><h3>Connect the repository in the console</h3><p>Sign in with GitLab OAuth, open "Project settings → Repository onboarding", match and tick projects where you are Maintainer / Owner, confirm. The bot adds itself as Developer and creates or repairs the webhook.</p></div></li>
            <li class="ca-step"><span class="ca-step-n">2</span><div><h3>Add your credential (if the deployment enforces scopes)</h3><p>"Personal settings → My credentials": paste an API key or login JSON, or log in interactively right in the browser. Then bind it to the project or group.</p></div></li>
            <li class="ca-step"><span class="ca-step-n">3</span><div><h3>Request the bot as reviewer, or comment a command</h3><p>Requesting the bot on an MR triggers review; <code>/fix</code>, <code>/plan approve</code> and friends drive the rest. Results land in the MR / Issue and in the console.</p></div></li>
          </ol>
          <div class="ca-panel ca-code-card">
            <div class="ca-code-head"><span>Merge request and issue comment examples</span><span class="ca-demo-tag">slash command</span></div>
            <pre class="ca-codeblock"><code><span class="c"># manual review on a specific agent, full scope</span>
<span class="k">/review</span> --agent <span class="s">codex</span> --scope <span class="s">full</span>

<span class="c"># edit, test, commit and push on the source branch directly</span>
<span class="k">/fix</span> --no-plan replace the time-dependent assertion in orders_spec with a fixed clock

<span class="c"># plan an issue; once approved the bot implements it and opens a Draft MR</span>
<span class="k">/plan</span> revise goal: server-side pagination; constraint: keep API paths
<span class="k">/plan</span> approve</code></pre>
            <p class="ca-note" style="margin: 0"><a :href="withBase('/guide/connect-repository')">Repository onboarding in detail →</a> · <a :href="withBase('/guide/credentials')">Credentials →</a></p>
          </div>
        </div>
      </div>
    </section>

    <section class="ca-sec" id="faq" aria-labelledby="ca-faq-title">
      <div class="ca-wrap">
        <div class="ca-sec-head"><p class="ca-eyebrow">FAQ</p><h2 id="ca-faq-title">Before you connect a project</h2></div>
        <div class="ca-faq">
          <details><summary>Does a review change my code?</summary><p class="ca-faq-a">Reviews are read-only and post feedback to GitLab. Fix, implementation, and rebase commands can update the source branch. An explicit request in an <a :href="withBase('/guide/session')">interactive session</a> can also authorize a change under the merge request's permissions.</p></details>
          <details><summary>Can I cancel a running task?</summary><p class="ca-faq-a">Use the task action in the console to cancel one run. In an MR comment, <code>/cancel</code> closes its current lifecycle, including active tasks and sessions.</p></details>
          <details><summary>Do I need to change the repository’s CI?</summary><p class="ca-faq-a">The bot receives GitLab events through a webhook. Connect it with project access and keep the repository’s own pipeline.</p></details>
          <details><summary>What if a task is blocked by authentication?</summary><p class="ca-faq-a">Check which credential was applied and ask your project maintainer if a binding is missing. <a :href="withBase('/operations/auth')">Authentication and credentials →</a></p></details>
          <details><summary>Why can’t I attach a terminal?</summary><p class="ca-faq-a">Check that the session is still open and the runtime supports the requested operation. <a :href="withBase('/guide/session')">Interactive sessions →</a></p></details>
          <details><summary>Which source platform does the agent use?</summary><p class="ca-faq-a">The application uses GitLab webhooks and OAuth. The Dev Agent source and documentation are hosted on GitHub.</p></details>
        </div>
      </div>
    </section>

    <section class="ca-cta" aria-labelledby="ca-cta-title">
      <div class="ca-wrap">
        <div class="ca-panel">
          <div>
            <h2 id="ca-cta-title">Console guide, or deploy your own</h2>
            <p>Build a first instance from source or deploy with a verified image manifest when a release is available.</p>
          </div>
          <div class="ca-cta-actions">
            <a class="ca-btn ca-btn-primary ca-btn-lg" :href="consoleUrl">Console guide</a>
            <a class="ca-btn ca-btn-lg" :href="withBase('/operations/deploy')">Deployment docs</a>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
