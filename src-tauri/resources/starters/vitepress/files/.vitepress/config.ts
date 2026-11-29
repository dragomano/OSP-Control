import { defineConfig } from 'vitepress';

export default defineConfig({
  title: '__DOMAIN__',
  srcDir: 'docs',
  outDir: 'public',
  vite: { server: { port: __PORT__ } },
  locales: {
    root: { label: 'English', lang: 'en' },__VITEPRESS_LOCALE__
  },
});
