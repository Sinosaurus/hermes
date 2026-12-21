// 文件职责：VitePress 中文文档站导航、侧栏、主题与本地搜索配置。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfigWithTheme } from 'vitepress';
import { themeMarkdown, themeViteConfig } from 'vitepress-theme-nova/node';
import type { ThemeConfig } from 'vitepress-theme-nova';

const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

export default defineConfigWithTheme<ThemeConfig>({
  base: '/hermes/',
  vite: themeViteConfig(),
  markdown: {
    config(md) {
      themeMarkdown(md, {
        demoRoot: fileURLToPath(new URL('../examples', import.meta.url)),
        mermaidNativeLabels: true,
      });
    },
  },
  lang: 'zh-CN',
  title: 'Hermes',
  description: '@nova-cbb/hermes（nova-hm）：批量收集 npm 制品、恢复安装树、内网导入与 tag 管理',
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: '/hermes/logo.svg' }]],
  themeConfig: {
    logo: '/logo.svg',
    navTags: [{ text: `v${version}`, tone: 'brand' }],
    nav: [
      { text: '使用', link: '/' },
      { text: '架构', link: '/architecture' },
      { text: '开发', link: '/development' },
    ],
    sidebar: [
      { text: '快速开始', link: '/' },
      { text: '跨隔离网采集增强', link: '/airgap-enhancements' },
      { text: 'HTTP 私服接入', link: '/http-registry' },
      { text: '实现架构与参数', link: '/architecture' },
      { text: '技术方案与操作手册', link: '/operations' },
      { text: '开发与校验', link: '/development' },
      { text: '文件职责', link: '/file-guide' },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/Sinosaurus/hermes' }],
    search: { provider: 'local' },
    outline: { label: '本页目录', level: [2, 3] },
    docFooter: { prev: '上一页', next: '下一页' },
    returnToTopLabel: '返回顶部',
    sidebarMenuLabel: '目录',
  },
});
