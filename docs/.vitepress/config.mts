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
  { link: '/guide/onboarding', en: 'Try the first review', zh: '体验首次评审' },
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
  { link: '/development/runtime', en: 'Docker and Substrate', zh: 'Docker 与 Substrate' },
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
  { link: '/operations/substrate-external', en: 'External Substrate', zh: '接入外部 Substrate' },
  { link: '/operations/substrate-egress', en: 'Substrate network paths', zh: 'Substrate 网关与出口' },
  { link: '/operations/browser-preview', en: 'Browser preview', zh: '浏览器预览' },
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
        detailedView: true,
        miniSearch: {
          options: {
            tokenize(text) {
              const base = text.split(/[\s\p{P}]+/u).filter(Boolean)
              if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') {
                return base
              }
              const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
              const tokens = [...base]
              for (const chunk of base) {
                if (!/[\u4e00-\u9fff]/.test(chunk)) continue
                const words: string[] = []
                for (const { segment, isWordLike } of segmenter.segment(chunk)) {
                  if (isWordLike) words.push(segment)
                }
                for (let i = 0; i < words.length; i += 1) {
                  tokens.push(words[i]!)
                  if (i + 1 < words.length) {
                    tokens.push(words[i]! + words[i + 1]!)
                  }
                }
              }
              return tokens
            },
          },
        },
        locales: {
          root: {
            translations: {
              button: { buttonText: 'Quick access', buttonAriaLabel: 'Search docs' },
              modal: {
                displayDetails: 'Display detailed list',
                resetButtonTitle: 'Reset search',
                backButtonTitle: 'Close search',
                noResultsText: 'No results for',
                footer: {
                  selectText: 'to select',
                  selectKeyAriaLabel: 'enter',
                  navigateText: 'to navigate',
                  navigateUpKeyAriaLabel: 'up arrow',
                  navigateDownKeyAriaLabel: 'down arrow',
                  closeText: 'to close',
                  closeKeyAriaLabel: 'escape',
                },
              },
            },
          },
          zh: {
            translations: {
              button: { buttonText: '快速访问', buttonAriaLabel: '搜索文档' },
              modal: {
                displayDetails: '显示详情列表',
                resetButtonTitle: '清除查询',
                backButtonTitle: '关闭搜索',
                noResultsText: '没有找到相关内容',
                footer: {
                  selectText: '打开',
                  selectKeyAriaLabel: '回车',
                  navigateText: '切换',
                  navigateUpKeyAriaLabel: '向上箭头',
                  navigateDownKeyAriaLabel: '向下箭头',
                  closeText: '关闭',
                  closeKeyAriaLabel: '退出键',
                },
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
