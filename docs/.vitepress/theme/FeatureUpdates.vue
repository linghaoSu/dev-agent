<script setup lang="ts">
import { computed } from 'vue'
import { withBase } from 'vitepress'

const props = defineProps<{ language: 'en' | 'zh' }>()

const content = {
  en: {
    title: 'Review views, terminal sessions, and AX',
    items: [
      {
        title: 'Review across revisions',
        detail: 'Open an available review view from the status note. Inspect its diff and findings, compare retained reviews, and use hover context where indexing supports it.',
        label: 'Review guide',
        path: '/guide/using-dev-agent#review-a-merge-request',
      },
      {
        title: 'Browser and CLI sessions',
        detail: 'Use the browser terminal for an available session or follow a task from the CLI. Session controls depend on the runtime and the signed-in identity.',
        label: 'Console guide',
        path: '/guide/using-dev-agent#console',
      },
      {
        title: 'AX runtime progress',
        detail: 'The source includes pinned project workspaces and isolated task inputs. Project-level task routing, read-only questions, and live hover-cache reuse have separate acceptance work.',
        label: 'AX roadmap',
        path: '/roadmap',
      },
    ],
  },
  zh: {
    title: '审查视图、终端会话与 AX',
    items: [
      {
        title: '跨提交查看审查',
        detail: '从状态评论打开可用的审查视图，查看本次差异和意见，比较保留的审查版本。索引支持时可查看悬停上下文。',
        label: '代码审查指南',
        path: '/guide/using-dev-agent#审查合并请求',
      },
      {
        title: '浏览器和 CLI 会话',
        detail: '从浏览器连接已开启的终端，或从 CLI 跟进任务。具体会话操作由运行后端和当前登录身份决定。',
        label: '控制台指南',
        path: '/guide/using-dev-agent#console',
      },
      {
        title: 'AX 运行时进度',
        detail: '源码已包含固定提交工作区和隔离任务输入。项目级任务接线、只读问答和真实悬停缓存复用各有独立验收项。',
        label: 'AX 路线图',
        path: '/roadmap',
      },
    ],
  },
}

const section = computed(() => content[props.language])
const prefix = computed(() => props.language === 'zh' ? '/zh' : '')
</script>

<template>
  <section id="recent-capabilities" class="ca-sec" aria-labelledby="ca-updates-title">
    <div class="ca-wrap">
      <div class="ca-sec-head">
        <h2 id="ca-updates-title">{{ section.title }}</h2>
      </div>
      <div class="ca-plat">
        <article v-for="item in section.items" :key="item.path" class="ca-panel">
          <h3>{{ item.title }}</h3>
          <p class="ca-note">{{ item.detail }}</p>
          <a :href="withBase(prefix + item.path)">{{ item.label }} →</a>
        </article>
      </div>
    </div>
  </section>
</template>
