import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { preact } from '@preact/preset-vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import { readCargoPackage } from './scripts/cargo-package.mjs';
import { daisyUIStyles } from './scripts/daisyui.ts';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const { productName } = JSON.parse(readFileSync(path('./src-tauri/tauri.conf.json'), 'utf8')) as {
  productName: string;
};

function demoAdapter(): Plugin {
  return {
    name: 'osp-demo-adapter',
    enforce: 'pre',
    resolveId(source, importer) {
      if (
        /^(?:\.\.?\/)+ospanel(?:\.ts)?$/.test(source) &&
        !importer?.replaceAll('\\', '/').includes('/src/demo/')
      )
        return path('./src/demo/adapter.ts');
    },
  };
}

function demoCacheDir(): string {
  // Separate the Vite process lock and dependency optimizer cache for each running demo.
  const directory = mkdtempSync(path('./node_modules/.vite-demo-'));
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Windows may still hold a file handle as Vite exits.
    }
  });
  return directory;
}

export default defineConfig(({ command, isPreview }) => ({
  ...(command === 'serve' && !isPreview ? { cacheDir: demoCacheDir() } : {}),
  plugins: [demoAdapter(), daisyUIStyles(), preact(), tailwindcss()],
  define: {
    'import.meta.env.VITE_APP_NAME': JSON.stringify(productName),
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(readCargoPackage().version),
    'import.meta.env.VITE_UI_WORKSHOP': JSON.stringify('1'),
  },
  server: { host: '127.0.0.1', port: 1421 },
  build: {
    outDir: 'dist-demo',
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      input: { demo: path('./demo.html'), app: path('./demo-app.html'), tray: path('./tray.html') },
      output: {
        codeSplitting: {
          groups: [
            { name: 'locales', test: /[\\/]resources[\\/]locales[\\/][^\\/]+\.json$/, maxSize: 500_000 },
          ],
        },
      },
    },
  },
}));
