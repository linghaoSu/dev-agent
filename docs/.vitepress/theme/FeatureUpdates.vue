<script setup lang="ts">
import { computed } from 'vue'
import { withBase } from 'vitepress'

const props = defineProps<{ language: 'en' | 'zh' }>()

const content = {
  en: {
    title: 'Review views, terminal sessions, and Substrate',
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
        label: 'Interactive sessions',
        path: '/guide/session',
      },
      {
        title: 'Substrate runtime progress',
        detail: 'Check which workflows are enabled, how the server verifies results, and when a suspended Actor can be reused.',
        label: 'Runtime guide',
        path: '/development/runtime',
      },
    ],
  },
  zh: {
    title: '审查视图、终端会话与 Substrate',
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
        label: '交互会话',
        path: '/guide/session',
      },
      {
        title: 'Substrate 运行时进度',
        detail: '了解可启用的流程、服务端如何验证结果，以及挂起的 Actor 何时可以复用。',
        label: '运行时指南',
        path: '/development/runtime',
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
