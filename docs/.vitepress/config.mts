import { defineConfig } from 'vitepress'

const guides = [
  { link: '/guide/getting-started', en: 'Get started', zh: '快速开始' },
  { link: '/guide/using-dev-agent', en: 'Use Dev Agent', zh: '日常使用' },
  { link: '/operations/deploy', en: 'Deployment', zh: '部署与运维' },
  { link: '/operations/agent-addons', en: 'Agent add-ons', zh: '可选 Agent 扩展' },
  { link: '/operations/environment-variables', en: 'Environment variables', zh: '环境变量' },
  { link: '/roadmap', en: 'Roadmap', zh: '路线图' },
]

const userPages = [
  { link: '/guide/connect-repository', en: 'Connect a repository', zh: '接入仓库' },
  { link: '/guide/commands', en: 'Command reference', zh: '命令参考' },
  { link: '/guide/console', en: 'Web console', zh: 'Web 控制台' },
  { link: '/guide/credentials', en: 'Credentials', zh: '接入凭证' },
  { link: '/guide/session', en: 'Interactive sessions', zh: '交互会话' },
  { link: '/guide/cli-watch', en: 'Command-line watching', zh: '命令行查看与控制' },
]

const handbook = [
  { link: '/development/', en: 'Developer handbook', zh: '开发者手册' },
  { link: '/development/architecture', en: 'Architecture', zh: '架构' },
  { link: '/development/ax-runtime', en: 'AX runtime', zh: 'AX 运行时' },
  { link: '/development/gitlab-webhook', en: 'GitLab webhook contract', zh: 'GitLab Webhook 契约' },
  { link: '/development/testing', en: 'Testing', zh: '测试约定' },
  { link: '/development/e2e-testing', en: 'End-to-end verification', zh: '端到端验证' },
  { link: '/development/skills', en: 'Skill packages', zh: '技能包' },
  { link: '/development/glossary', en: 'Glossary', zh: '术语表' },
]

const operatorPages = [
  { link: '/operations/auth', en: 'Authentication and credentials', zh: '认证与凭证' },
  { link: '/operations/disk-and-images', en: 'Disk, images, and rollback', zh: '磁盘、镜像和回滚' },
  { link: '/operations/task-control', en: 'Tasks and sessions', zh: '任务与会话' },
  { link: '/operations/webhook-inbox', en: 'Webhook deliveries', zh: 'Webhook 投递' },
  { link: '/operations/selenium-preview', en: 'Browser preview', zh: '浏览器预览' },
  { link: '/operations/ax-guest-channel', en: 'AX connectivity', zh: 'AX 连通性' },
]

function navigation(locale: 'en' | 'zh') {
  const prefix = locale === 'zh' ? '/zh' : ''
  const overview = { text: locale === 'zh' ? '文档总览' : 'Overview', link: prefix + '/overview' }
  const design = { text: locale === 'zh' ? '设计资料' : 'Design', link: prefix + '/design/feature-brief' }
  const consoleGuide = { text: locale === 'zh' ? '控制台指南' : 'Console guide', link: prefix + '/guide/console' }
  const localizedLink = (page: (typeof guides)[number]) => ({ text: page[locale], link: prefix + page.link })
  const guideItems = guides.map(localizedLink)
  const [handbookHome, ...handbookItems] = handbook.map(localizedLink)
  const [quickStart, usage, deployment, ...otherGuides] = guideItems
  return {
    nav: [
      overview,
      { ...quickStart, text: locale === 'zh' ? '使用指南' : 'User guide' },
      { ...deployment, text: locale === 'zh' ? '运维手册' : 'Operations' },
      handbookHome,
      design,
      consoleGuide,
    ],
    sidebar: [
      overview,
      quickStart,
      { ...usage, collapsed: false, items: userPages.map(localizedLink) },
      { ...deployment, collapsed: false, items: operatorPages.map(localizedLink) },
      ...otherGuides,
      { ...handbookHome, collapsed: false, items: handbookItems },
      design,
    ],
  }
}

export default defineConfig({
  title: 'Dev Agent',
  description: 'Deploy Dev Agent and use it to review changes and work on GitLab issues.',
  base: process.env.DOCS_BASE_PATH || '/',
  head: [['link', { rel: 'icon', type: 'image/png', href: (process.env.DOCS_BASE_PATH || '/') + 'logo-mark.png' }]],
  markdown: {
    config(md) {
      md.renderer.rules.table_open = () => '<div class="ca-table-scroll"><table>'
      md.renderer.rules.table_close = () => '</table></div>'
    },
  },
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
        footer: { message: '页面中的任务、数字和配置均为示例数据。', copyright: 'Dev Agent · GitLab' },
      },
    },
  },
  themeConfig: {
    i18nRouting: true,
    logo: { src: '/logo-mark.png', alt: '' },
    search: {
      provider: 'local',
      options: {
        locales: {
          zh: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                noResultsText: '没有找到相关内容',
                resetButtonTitle: '清除',
                footer: { selectText: '打开', navigateText: '切换', closeText: '关闭' },
              },
            },
          },
        },
      },
    },
    editLink: {
      pattern: 'https://github.com/linghaoSu/dev-agent/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },
    footer: { message: 'Tasks, counts, and settings shown here are examples.', copyright: 'Dev Agent · GitLab' },
    socialLinks: [{ icon: 'github', link: 'https://github.com/linghaoSu/dev-agent' }],
  },
})
