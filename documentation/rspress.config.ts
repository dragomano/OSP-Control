import path from 'node:path';
import { defineConfig } from '@rspress/core';
import rspressPluginFileTree from 'rspress-plugin-file-tree';
import { remarkMermaid } from './scripts/remark-mermaid.mjs';
import { remarkSteps } from './scripts/remark-steps.mjs';
import { versions } from './scripts/versions.mjs';

export default defineConfig({
  outDir: 'dist',
  webMcp: false,
  llms: false,
  sitemap: false,
  lang: 'en',
  locales: [
    {
      lang: 'en',
      label: 'English',
      title: 'Open Server Panel — Documentation',
      description:
        'Documentation for Open Server Panel (OSPanel) — a portable WAMP development stack for Windows.',
    },
    {
      lang: 'ru',
      label: 'Русский',
      title: 'Open Server Panel — Документация',
      description:
        'Документация Open Server Panel (OSPanel) — портативного WAMP-стека для веб-разработки под Windows.',
    },
  ],
  multiVersion: {
    default: 'latest',
    versions,
  },
  title: 'Open Server Panel',
  icon: '/favicon.svg',
  markdown: {
    link: {
      checkAnchors: true,
    },
    showLineNumbers: false,
    remarkPlugins: [remarkSteps, remarkMermaid],
    globalComponents: [
      path.join(__dirname, 'theme/Steps.tsx'),
      path.join(__dirname, 'theme/MermaidRender.tsx'),
    ],
  },
  themeConfig: {
    footer: {
      message: 'Documentation generated from the official Open Server Panel GitHub wiki.',
      copyright: '© Open Server Panel',
    },
    socialLinks: [
      {
        icon: 'github',
        mode: 'link',
        content: 'https://github.com/OSPanel/OpenServerPanel',
      },
    ],
  },
  plugins: [rspressPluginFileTree({ initialExpandDepth: Infinity })],
});
