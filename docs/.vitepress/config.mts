import { defineConfig } from 'vitepress'

const guides = [
  { link: '/guide/getting-started', en: 'Get started', zh: '快速开始' },
  { link: '/guide/using-dev-agent', en: 'Use Dev Agent', zh: '日常使用' },
  { link: '/operations/deploy', en: 'Deployment', zh: '部署与运维' },
  { link: '/operations/agent-addons', en: 'Agent add-ons', zh: '可选 Agent 扩展' },
  { link: '/operations/environment-variables', en: 'Environment variables', zh: '环境变量' },
  { link: '/roadmap', en: 'Roadmap', zh: '路线图' },
]

function navigation(locale: 'en' | 'zh') {
  const prefix = locale === 'zh' ? '/zh' : ''
  const items = guides.map(page => ({ text: page[locale], link: prefix + page.link }))
  return { nav: [items[0], items[1], items[5]], sidebar: items }
}

export default defineConfig({
  title: 'Dev Agent',
  description: 'Deploy Dev Agent and use it to review changes and work on GitLab issues.',
  base: process.env.DOCS_BASE_PATH || '/',
  // Keep the registry fixture in source; the old public URL redirects to the canonical page.
  srcExclude: ['en/operations/environment-variables.md'],
  locales: {
    root: { label: 'English', lang: 'en', themeConfig: navigation('en') },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      description: '部署 Dev Agent，在 GitLab 中评审变更、处理议题并查看任务。',
      themeConfig: {
        ...navigation('zh'),
        outline: { label: '本页内容' },
        docFooter: { prev: '上一页', next: '下一页' },
        returnToTopLabel: '返回顶部',
        sidebarMenuLabel: '目录',
        darkModeSwitchLabel: '外观',
        langMenuLabel: '选择语言',
      },
    },
  },
  themeConfig: {
    i18nRouting: true,
    socialLinks: [{ icon: 'github', link: 'https://github.com/linghaoSu/dev-agent' }],
  },
})
